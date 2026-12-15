import { defaultValue, validateValue } from '../../core/definitions/fields.js';
import { ExecutionError, ValidationError, type Issue } from '../../core/errors.js';
import type { NewEvent } from '../../core/events/types.js';
import type { ExecutionModel, StepResult } from '../../core/execution/model.js';
import { deepClone } from '../../core/json.js';
import { sortedEntityIds, type CmpOp, type ComponentValue, type EcsDefinitions, type EcsEventPayload, type EcsInput, type EcsState, type Expr, type Op, type SystemDef } from './types.js';
import { buildComponentValue, fieldDef, validateDefinitions, validateEvent, validateState } from './validate.js';

type Payload<T extends EcsEventPayload['type']> = Omit<Extract<EcsEventPayload, { type: T }>, 'type'>;

/**
 * Collects events while applying them to a working copy, so `state` always equals replay.
 *
 * Copy-on-write: the working state starts as a shallow copy of the entity map that shares entity
 * objects with the input state. An entity is copied (two levels: entity -> component objects)
 * the first time an event touches it. `apply` only ever replaces field values, never mutates
 * them in place, so sharing deeper values is safe.
 */
class Tx {
  readonly events: NewEvent[] = [];
  readonly trace: unknown[] = [];
  readonly state: EcsState;
  private owned = new Set<string>();
  constructor(base: EcsState, readonly tick: number) {
    this.state = { tick: base.tick, nextEntity: base.nextEntity, entities: { ...base.entities } };
  }
  emit<T extends EcsEventPayload['type']>(type: T, payload: Payload<T>): void {
    const event: NewEvent = { type, category: type === 'TickCompleted' ? 'execution' : 'mutation', tick: this.tick, payload };
    const entity = (payload as { entity?: string }).entity;
    if (entity !== undefined && !this.owned.has(entity)) {
      const shared = this.state.entities[entity];
      if (shared) this.state.entities[entity] = copyEntity(shared);
      this.owned.add(entity);
    }
    ecsModel.apply(this.state, event);
    this.events.push(event);
  }
}

function copyEntity(e: Record<string, ComponentValue>): Record<string, ComponentValue> {
  const out: Record<string, ComponentValue> = {};
  for (const c in e) out[c] = { ...e[c] };
  return out;
}

export const ecsModel: ExecutionModel<EcsDefinitions, EcsState, EcsInput> = {
  id: 'ecs',

  validateDefinitions,
  validateState,
  validateEvent,

  initialState: () => ({ tick: 0, nextEntity: 1, entities: {} }),

  clockOf: (state) => state.tick,

  step(defs, state, input): StepResult<EcsState> {
    const tx = new Tx(state, input.kind === 'tick' ? state.tick + 1 : state.tick);
    if (input.kind === 'tick') runTick(defs, tx);
    else applyInput(defs, tx, input);
    return { events: tx.events, state: tx.state, trace: tx.trace };
  },

  apply(state, event) {
    const p = event.payload as EcsEventPayload & Record<string, unknown>;
    switch (event.type) {
      case 'EntityCreated': {
        const n = Number((p.entity as string).slice(1));
        state.entities[p.entity as string] = {};
        state.nextEntity = Math.max(state.nextEntity, n + 1);
        return;
      }
      case 'EntityDeleted':
        delete state.entities[p.entity as string];
        return;
      case 'ComponentAdded':
        entityOrThrow(state, p.entity as string)[p.component as string] = deepClone(p.value as ComponentValue);
        return;
      case 'ComponentRemoved':
        delete entityOrThrow(state, p.entity as string)[p.component as string];
        return;
      case 'FieldSet': {
        const comp = entityOrThrow(state, p.entity as string)[p.component as string];
        if (!comp) throw new ExecutionError(`Entity ${String(p.entity)} has no component ${String(p.component)}`);
        comp[p.field as string] = cloneValue(p.value);
        return;
      }
      case 'TickCompleted':
        state.tick = p.tick as number;
        return;
      default:
        throw new ExecutionError(`Unknown ECS event type "${event.type}"`);
    }
  },
};

/** Primitives need no copy; structuredClone is comparatively expensive on the hot path. */
function cloneValue<T>(v: T): T {
  return typeof v === 'object' && v !== null ? deepClone(v) : v;
}

function entityOrThrow(state: EcsState, id: string) {
  const e = state.entities[id];
  if (!e) throw new ExecutionError(`Unknown entity "${id}"`, { entity: id });
  return e;
}

// ------------------------------------------------------------------ inputs (user edits)

function applyInput(defs: EcsDefinitions, tx: Tx, input: EcsInput): void {
  const fail = (issues: Issue[]) => {
    if (issues.length) throw new ValidationError(issues, 'Invalid input');
  };
  switch (input.kind) {
    case 'createEntity': {
      const id = `e${tx.state.nextEntity}`;
      const values: Array<[string, ComponentValue]> = [];
      for (const [c, partial] of Object.entries(input.components ?? {})) {
        const { value, issues } = buildComponentValue(defs, c, partial, `components.${c}`);
        fail(issues);
        values.push([c, value]);
      }
      tx.emit('EntityCreated', { entity: id, cause: 'input' });
      for (const [c, value] of values) tx.emit('ComponentAdded', { entity: id, component: c, value, cause: 'input' });
      return;
    }
    case 'deleteEntity':
      requireEntity(tx.state, input.entity);
      tx.emit('EntityDeleted', { entity: input.entity, cause: 'input' });
      return;
    case 'addComponent': {
      const e = requireEntity(tx.state, input.entity);
      if (e[input.component]) fail([{ path: input.component, message: `entity ${input.entity} already has ${input.component}` }]);
      const { value, issues } = buildComponentValue(defs, input.component, input.values, input.component);
      fail(issues);
      tx.emit('ComponentAdded', { entity: input.entity, component: input.component, value, cause: 'input' });
      return;
    }
    case 'removeComponent': {
      const e = requireEntity(tx.state, input.entity);
      if (!e[input.component]) fail([{ path: input.component, message: `entity ${input.entity} has no ${input.component}` }]);
      tx.emit('ComponentRemoved', { entity: input.entity, component: input.component, cause: 'input' });
      return;
    }
    case 'setField': {
      const e = requireEntity(tx.state, input.entity);
      const path = `${input.component}.${input.field}`;
      const comp = e[input.component];
      if (!comp) fail([{ path, message: `entity ${input.entity} has no ${input.component}` }]);
      const fd = fieldDef(defs, input.component, input.field);
      if (!fd) fail([{ path, message: `component "${input.component}" has no field "${input.field}"` }]);
      fail(validateValue(fd!, input.value, path));
      tx.emit('FieldSet', { entity: input.entity, component: input.component, field: input.field, value: input.value, previous: comp![input.field] ?? defaultValue(fd!), cause: 'input' });
      return;
    }
    default:
      throw new ValidationError([{ path: 'kind', message: `unknown input kind "${String((input as { kind: unknown }).kind)}"` }]);
  }
}

function requireEntity(state: EcsState, id: string) {
  const e = state.entities[id];
  if (!e) throw new ValidationError([{ path: 'entity', message: `unknown entity "${id}"` }]);
  return e;
}

// ------------------------------------------------------------------ systems

function runTick(defs: EcsDefinitions, tx: Tx): void {
  const systems = defs.systems.filter((s) => s.enabled !== false).sort((a, b) => a.order - b.order);
  for (const sys of systems) {
    // Match against the entity set at the start of the system; entities created during it run next tick.
    const matching = sortedEntityIds(tx.state).filter((id) => sys.requires.every((c) => tx.state.entities[id]?.[c]));
    const before = tx.events.length;
    for (const entity of matching) {
      if (!tx.state.entities[entity] || !sys.requires.every((c) => tx.state.entities[entity]?.[c])) continue; // deleted/changed by an earlier op
      try {
        runOps(defs, tx, sys, entity, sys.ops);
      } catch (err) {
        if (err instanceof ExecutionError) throw err;
        throw new ExecutionError(`System "${sys.name}" failed on ${entity} at tick ${tx.tick}: ${(err as Error).message}`, { system: sys.name, entity, tick: tx.tick });
      }
    }
    tx.trace.push({ system: sys.name, matched: matching.length, events: tx.events.length - before });
  }
  tx.emit('TickCompleted', { tick: tx.tick });
}

function runOps(defs: EcsDefinitions, tx: Tx, sys: SystemDef, entity: string, ops: Op[]): void {
  const ctx = { defs, tx, sys, entity };
  for (const op of ops) {
    if (!tx.state.entities[entity]) return; // deleted earlier in this op list
    switch (op.op) {
      case 'set':
      case 'add':
      case 'sub': {
        const [component, field] = op.target.split('.') as [string, string];
        const current = readField(ctx, component, field);
        const v = evaluate(ctx, op.value);
        const next = op.op === 'set' ? v : arith(op.op, current, v);
        writeField(ctx, component, field, next, current);
        break;
      }
      case 'if':
        runOps(defs, tx, sys, entity, truthy(evaluate(ctx, op.cond)) ? op.then : op.else ?? []);
        break;
      case 'createEntity': {
        const id = `e${tx.state.nextEntity}`;
        const values: Array<[string, ComponentValue]> = [];
        for (const [c, exprs] of Object.entries(op.components)) {
          const partial = Object.fromEntries(Object.entries(exprs).map(([f, e]) => [f, evaluate(ctx, e)]));
          values.push([c, buildChecked(defs, c, partial, sys, entity)]);
        }
        tx.emit('EntityCreated', { entity: id, cause: sys.name });
        for (const [c, value] of values) tx.emit('ComponentAdded', { entity: id, component: c, value, cause: sys.name });
        break;
      }
      case 'deleteEntity':
        tx.emit('EntityDeleted', { entity, cause: sys.name });
        return;
      case 'addComponent': {
        if (tx.state.entities[entity]![op.component]) break; // idempotent: already present
        const partial = Object.fromEntries(Object.entries(op.values ?? {}).map(([f, e]) => [f, evaluate(ctx, e)]));
        tx.emit('ComponentAdded', { entity, component: op.component, value: buildChecked(defs, op.component, partial, sys, entity), cause: sys.name });
        break;
      }
      case 'removeComponent':
        if (tx.state.entities[entity]![op.component]) tx.emit('ComponentRemoved', { entity, component: op.component, cause: sys.name });
        break;
    }
  }
}

interface Ctx {
  defs: EcsDefinitions;
  tx: Tx;
  sys: SystemDef;
  entity: string;
}

function buildChecked(defs: EcsDefinitions, component: string, partial: ComponentValue, sys: SystemDef, entity: string): ComponentValue {
  const { value, issues } = buildComponentValue(defs, component, partial, component);
  if (issues.length) throw new ExecutionError(`System "${sys.name}" produced an invalid ${component} for ${entity}: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  return value;
}

function readField(ctx: Ctx, component: string, field: string): unknown {
  const comp = ctx.tx.state.entities[ctx.entity]?.[component];
  if (!comp) throw new ExecutionError(`System "${ctx.sys.name}": ${ctx.entity} no longer has ${component}`, { system: ctx.sys.name, entity: ctx.entity });
  return field in comp ? comp[field] : defaultValue(fieldDef(ctx.defs, component, field)!);
}

function writeField(ctx: Ctx, component: string, field: string, value: unknown, previous: unknown): void {
  const fd = fieldDef(ctx.defs, component, field)!;
  const issues = validateValue(fd, value, `${component}.${field}`);
  if (issues.length) {
    throw new ExecutionError(`System "${ctx.sys.name}" wrote an invalid value to ${ctx.entity}.${component}.${field} at tick ${ctx.tx.tick}: ${issues[0]!.message}`, {
      system: ctx.sys.name,
      entity: ctx.entity,
      tick: ctx.tx.tick,
    });
  }
  ctx.tx.emit('FieldSet', { entity: ctx.entity, component, field, value, previous, cause: ctx.sys.name });
}

function evaluate(ctx: Ctx, e: Expr): unknown {
  if (typeof e !== 'object' || e === null) return e;
  if (Array.isArray(e)) return [...e];
  if ('ref' in e) {
    if (e.ref === '$tick') return ctx.tx.tick;
    if (e.ref === '$entity') return ctx.entity;
    const [c, f] = e.ref.split('.') as [string, string];
    return readField(ctx, c, f);
  }
  if ('add' in e) return arith('add', evaluate(ctx, e.add[0]), evaluate(ctx, e.add[1]));
  if ('sub' in e) return arith('sub', evaluate(ctx, e.sub[0]), evaluate(ctx, e.sub[1]));
  if ('mul' in e) return arith('mul', evaluate(ctx, e.mul[0]), evaluate(ctx, e.mul[1]));
  if ('cmp' in e) return compare(e.cmp, evaluate(ctx, e.a), evaluate(ctx, e.b));
  if ('and' in e) return e.and.every((x) => truthy(evaluate(ctx, x)));
  if ('or' in e) return e.or.some((x) => truthy(evaluate(ctx, x)));
  if ('not' in e) return !truthy(evaluate(ctx, e.not));
  if ('has' in e) return Boolean(ctx.tx.state.entities[ctx.entity]?.[e.has]);
  throw new ExecutionError(`Unknown expression ${JSON.stringify(e)}`);
}

function arith(op: 'add' | 'sub' | 'mul', a: unknown, b: unknown): unknown {
  const f = op === 'add' ? (x: number, y: number) => x + y : op === 'sub' ? (x: number, y: number) => x - y : (x: number, y: number) => x * y;
  if (typeof a === 'number' && typeof b === 'number') return f(a, b);
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return a.map((x, i) => f(x as number, b[i] as number));
  if (Array.isArray(a) && typeof b === 'number') return a.map((x) => f(x as number, b));
  throw new ExecutionError(`Cannot ${op} ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
}

function compare(op: CmpOp, a: unknown, b: unknown): boolean {
  switch (op) {
    case '==':
      return JSON.stringify(a) === JSON.stringify(b);
    case '!=':
      return JSON.stringify(a) !== JSON.stringify(b);
  }
  if (typeof a !== typeof b || (typeof a !== 'number' && typeof a !== 'string')) {
    throw new ExecutionError(`Cannot compare ${JSON.stringify(a)} ${op} ${JSON.stringify(b)}`);
  }
  const x = a as number | string;
  const y = b as number | string;
  return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
}

function truthy(v: unknown): boolean {
  return Boolean(v);
}
