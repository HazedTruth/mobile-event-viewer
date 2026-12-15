import { defaultValue, normalizeFieldDef, validateFieldDef, validateValue, type FieldDef } from '../../core/definitions/fields.js';
import type { Issue } from '../../core/errors.js';
import type { NewEvent } from '../../core/events/types.js';
import { isValidName, NAME_RULE } from '../../core/ids.js';
import { isPlainObject } from '../../core/json.js';
import type { ComponentValue, EcsDefinitions, EcsState, Expr, Op, SystemDef } from './types.js';

export function fieldDefs(defs: EcsDefinitions, component: string): Record<string, FieldDef> | undefined {
  const c = defs.components[component];
  if (!c) return undefined;
  return Object.fromEntries(Object.entries(c.fields).map(([k, v]) => [k, normalizeFieldDef(v)]));
}

export function fieldDef(defs: EcsDefinitions, component: string, field: string): FieldDef | undefined {
  return fieldDefs(defs, component)?.[field];
}

/** Fill omitted fields with defaults, then validate the full component value. */
export function buildComponentValue(defs: EcsDefinitions, component: string, partial: unknown, path: string): { value: ComponentValue; issues: Issue[] } {
  const fields = fieldDefs(defs, component);
  if (!fields) return { value: {}, issues: [{ path, message: `unknown component "${component}"` }] };
  if (partial !== undefined && !isPlainObject(partial)) return { value: {}, issues: [{ path, message: 'component value must be an object' }] };
  const value: ComponentValue = {};
  for (const [name, def] of Object.entries(fields)) {
    value[name] = partial && name in partial ? structuredClone(partial[name]) : defaultValue(def);
  }
  for (const key of Object.keys(partial ?? {})) if (!(key in fields)) value[key] = (partial as ComponentValue)[key];
  return { value, issues: validateComponentValue(defs, component, value, path) };
}

export function validateComponentValue(defs: EcsDefinitions, component: string, value: unknown, path: string): Issue[] {
  const fields = fieldDefs(defs, component);
  if (!fields) return [{ path, message: `unknown component "${component}"` }];
  return validateValue({ type: 'object', fields }, value, path);
}

// ------------------------------------------------------------------ definitions

export function validateDefinitions(defs: unknown): Issue[] {
  if (!isPlainObject(defs)) return [{ path: '', message: 'definitions must be an object' }];
  const issues: Issue[] = [];
  if (!isPlainObject(defs.components)) issues.push({ path: 'components', message: 'must be an object' });
  if (!Array.isArray(defs.systems)) issues.push({ path: 'systems', message: 'must be an array' });
  if (issues.length) return issues;
  const d = defs as unknown as EcsDefinitions;

  for (const [name, comp] of Object.entries(d.components)) {
    const p = `components.${name}`;
    if (!isValidName(name)) issues.push({ path: p, message: `invalid component name: ${NAME_RULE}` });
    if (!isPlainObject(comp) || !isPlainObject(comp.fields)) {
      issues.push({ path: `${p}.fields`, message: 'component must have a "fields" object' });
      continue;
    }
    for (const [field, fdef] of Object.entries(comp.fields)) {
      if (!isValidName(field)) issues.push({ path: `${p}.fields.${field}`, message: `invalid field name: ${NAME_RULE}` });
      issues.push(...validateFieldDef(normalizeFieldDef(fdef), `${p}.fields.${field}`));
    }
  }

  const names = new Set<string>();
  const orders = new Map<number, string>();
  d.systems.forEach((sys, i) => {
    const p = `systems[${i}]${isPlainObject(sys) && typeof sys.name === 'string' ? `(${sys.name})` : ''}`;
    if (!isPlainObject(sys)) {
      issues.push({ path: p, message: 'system must be an object' });
      return;
    }
    if (typeof sys.name !== 'string' || !isValidName(sys.name)) issues.push({ path: `${p}.name`, message: `invalid system name: ${NAME_RULE}` });
    else if (names.has(sys.name)) issues.push({ path: `${p}.name`, message: `duplicate system name "${sys.name}"` });
    else names.add(sys.name);
    if (!Number.isSafeInteger(sys.order)) issues.push({ path: `${p}.order`, message: 'order must be an integer' });
    else if (orders.has(sys.order)) issues.push({ path: `${p}.order`, message: `order ${sys.order} already used by "${orders.get(sys.order)}"; execution order must be explicit` });
    else orders.set(sys.order, sys.name);
    if (!Array.isArray(sys.requires)) {
      issues.push({ path: `${p}.requires`, message: 'must be an array of component names' });
      return;
    }
    for (const r of sys.requires) if (!d.components[r]) issues.push({ path: `${p}.requires`, message: `unknown component "${r}"` });
    if (!Array.isArray(sys.ops)) issues.push({ path: `${p}.ops`, message: 'must be an array' });
    else issues.push(...validateOps(d, sys as SystemDef, sys.ops as Op[], `${p}.ops`));
  });
  return issues;
}

function validateOps(d: EcsDefinitions, sys: SystemDef, ops: Op[], path: string): Issue[] {
  const issues: Issue[] = [];
  ops.forEach((op, i) => {
    const p = `${path}[${i}]`;
    if (!isPlainObject(op)) {
      issues.push({ path: p, message: 'op must be an object' });
      return;
    }
    switch (op.op) {
      case 'set':
      case 'add':
      case 'sub': {
        const f = checkRef(d, sys, op.target, `${p}.target`, issues);
        if (f && op.op !== 'set' && !['number', 'integer', 'vector'].includes(f.type)) {
          issues.push({ path: `${p}.target`, message: `"${op.op}" needs a number, integer or vector field; "${op.target}" is ${f.type}` });
        }
        validateExpr(d, sys, op.value, `${p}.value`, issues);
        break;
      }
      case 'if':
        validateExpr(d, sys, op.cond, `${p}.cond`, issues);
        if (!Array.isArray(op.then)) issues.push({ path: `${p}.then`, message: 'must be an array of ops' });
        else issues.push(...validateOps(d, sys, op.then, `${p}.then`));
        if (op.else !== undefined) {
          if (!Array.isArray(op.else)) issues.push({ path: `${p}.else`, message: 'must be an array of ops' });
          else issues.push(...validateOps(d, sys, op.else, `${p}.else`));
        }
        break;
      case 'createEntity':
        if (!isPlainObject(op.components)) {
          issues.push({ path: `${p}.components`, message: 'must be an object of component -> field expressions' });
          break;
        }
        for (const [c, vals] of Object.entries(op.components)) {
          if (!d.components[c]) issues.push({ path: `${p}.components.${c}`, message: `unknown component "${c}"` });
          else checkValues(d, sys, c, vals, `${p}.components.${c}`, issues);
        }
        break;
      case 'deleteEntity':
        break;
      case 'addComponent':
        if (!d.components[op.component]) issues.push({ path: `${p}.component`, message: `unknown component "${op.component}"` });
        else if (op.values !== undefined) checkValues(d, sys, op.component, op.values, `${p}.values`, issues);
        break;
      case 'removeComponent':
        if (!d.components[op.component]) issues.push({ path: `${p}.component`, message: `unknown component "${op.component}"` });
        break;
      default:
        issues.push({ path: `${p}.op`, message: `unknown op "${String((op as { op: unknown }).op)}" (expected set, add, sub, if, createEntity, deleteEntity, addComponent, removeComponent)` });
    }
  });
  return issues;
}

function checkValues(d: EcsDefinitions, sys: SystemDef, component: string, vals: unknown, path: string, issues: Issue[]) {
  if (!isPlainObject(vals)) {
    issues.push({ path, message: 'must be an object of field -> expression' });
    return;
  }
  for (const [f, expr] of Object.entries(vals)) {
    if (!fieldDef(d, component, f)) issues.push({ path: `${path}.${f}`, message: `component "${component}" has no field "${f}"` });
    validateExpr(d, sys, expr as Expr, `${path}.${f}`, issues);
  }
}

/** A ref must name a field of a component the system requires, so it is guaranteed present. */
function checkRef(d: EcsDefinitions, sys: SystemDef, ref: unknown, path: string, issues: Issue[]): FieldDef | undefined {
  if (typeof ref !== 'string') {
    issues.push({ path, message: 'reference must be a "Component.field" string' });
    return undefined;
  }
  const [component, field, extra] = ref.split('.');
  if (!component || !field || extra !== undefined) {
    issues.push({ path, message: `"${ref}" must have the form "Component.field"` });
    return undefined;
  }
  const f = fieldDef(d, component, field);
  if (!d.components[component]) issues.push({ path, message: `unknown component "${component}"` });
  else if (!f) issues.push({ path, message: `component "${component}" has no field "${field}"` });
  else if (!sys.requires.includes(component)) {
    issues.push({ path, message: `system "${sys.name}" reads "${ref}" but does not require "${component}"` });
  }
  return f;
}

function validateExpr(d: EcsDefinitions, sys: SystemDef, e: unknown, path: string, issues: Issue[]): void {
  if (typeof e === 'number' || typeof e === 'boolean' || typeof e === 'string') return;
  if (Array.isArray(e)) {
    if (!e.every((n) => typeof n === 'number')) issues.push({ path, message: 'array literals may only contain numbers (vectors)' });
    return;
  }
  if (!isPlainObject(e)) {
    issues.push({ path, message: 'invalid expression' });
    return;
  }
  const keys = Object.keys(e);
  if ('ref' in e) {
    if (e.ref === '$tick' || e.ref === '$entity') return;
    checkRef(d, sys, e.ref, `${path}.ref`, issues);
  } else if ('add' in e || 'sub' in e || 'mul' in e) {
    const k = keys[0] as 'add' | 'sub' | 'mul';
    const args = e[k];
    if (!Array.isArray(args) || args.length !== 2) issues.push({ path: `${path}.${k}`, message: 'expects exactly two operands' });
    else args.forEach((a, i) => validateExpr(d, sys, a, `${path}.${k}[${i}]`, issues));
  } else if ('cmp' in e) {
    if (!['<', '<=', '==', '!=', '>', '>='].includes(e.cmp as string)) issues.push({ path: `${path}.cmp`, message: `unknown comparison "${String(e.cmp)}"` });
    validateExpr(d, sys, e.a, `${path}.a`, issues);
    validateExpr(d, sys, e.b, `${path}.b`, issues);
  } else if ('and' in e || 'or' in e) {
    const k = 'and' in e ? 'and' : 'or';
    const args = e[k];
    if (!Array.isArray(args)) issues.push({ path: `${path}.${k}`, message: 'expects an array' });
    else args.forEach((a, i) => validateExpr(d, sys, a, `${path}.${k}[${i}]`, issues));
  } else if ('not' in e) {
    validateExpr(d, sys, e.not, `${path}.not`, issues);
  } else if ('has' in e) {
    if (typeof e.has !== 'string' || !d.components[e.has]) issues.push({ path: `${path}.has`, message: `unknown component "${String(e.has)}"` });
  } else {
    issues.push({ path, message: `unknown expression with keys ${keys.join(', ') || '(none)'}` });
  }
}

// ------------------------------------------------------------------ events

const ECS_EVENT_TYPES = ['EntityCreated', 'EntityDeleted', 'ComponentAdded', 'ComponentRemoved', 'FieldSet', 'TickCompleted'];

export function validateEvent(defs: EcsDefinitions, event: NewEvent): Issue[] {
  const p = event.payload as Record<string, unknown>;
  if (!ECS_EVENT_TYPES.includes(event.type)) return [{ path: 'type', message: `unknown ECS event type "${event.type}"` }];
  if (!isPlainObject(p)) return [{ path: 'payload', message: 'must be an object' }];
  if (event.type === 'TickCompleted') return Number.isSafeInteger(p.tick) ? [] : [{ path: 'payload.tick', message: 'must be an integer' }];
  if (typeof p.entity !== 'string' || !/^e\d+$/.test(p.entity)) return [{ path: 'payload.entity', message: 'invalid entity id' }];
  if (event.type === 'ComponentAdded') return validateComponentValue(defs, String(p.component), p.value, `payload.value(${String(p.component)})`);
  if (event.type === 'ComponentRemoved' && !defs.components[String(p.component)]) {
    return [{ path: 'payload.component', message: `unknown component "${String(p.component)}"` }];
  }
  if (event.type === 'FieldSet') {
    const fd = fieldDef(defs, String(p.component), String(p.field));
    if (!fd) return [{ path: 'payload', message: `unknown field "${String(p.component)}.${String(p.field)}"` }];
    return validateValue(fd, p.value, `payload.value(${String(p.component)}.${String(p.field)})`);
  }
  return [];
}

// ------------------------------------------------------------------ state

export function validateState(defs: EcsDefinitions, state: EcsState): Issue[] {
  const issues: Issue[] = [];
  for (const [id, comps] of Object.entries(state.entities)) {
    for (const [c, value] of Object.entries(comps)) {
      const p = `entities.${id}.${c}`;
      if (!defs.components[c]) {
        issues.push({ path: p, message: `component "${c}" is not defined (removing a component in use requires a migration)` });
        continue;
      }
      // Missing fields are allowed (read as defaults); extra or ill-typed fields are not.
      const fields = fieldDefs(defs, c)!;
      for (const [f, v] of Object.entries(value)) {
        const fd = fields[f];
        if (!fd) issues.push({ path: `${p}.${f}`, message: `field "${f}" is not defined on "${c}" (renaming/removing a field in use requires a migration)` });
        else issues.push(...validateValue(fd, v, `${p}.${f}`));
      }
    }
  }
  return issues;
}
