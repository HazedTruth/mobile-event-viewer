import type { FieldDef } from '../../core/definitions/fields.js';

export interface ComponentDef {
  /** Field name -> definition. The shorthand `"number"` is accepted for `{ "type": "number" }`. */
  fields: Record<string, FieldDef | string>;
  description?: string;
}

// ------------------------------------------------------------------ expressions

export type CmpOp = '<' | '<=' | '==' | '!=' | '>' | '>=';

/**
 * Structured (non-scripting) expressions evaluated against the current entity.
 * `{ "ref": "Velocity.dx" }` reads a field; `{ "ref": "$tick" }` / `{ "ref": "$entity" }` read context.
 */
export type Expr =
  | number
  | boolean
  | string
  | { ref: string }
  | { add: [Expr, Expr] }
  | { sub: [Expr, Expr] }
  | { mul: [Expr, Expr] }
  | { cmp: CmpOp; a: Expr; b: Expr }
  | { and: Expr[] }
  | { or: Expr[] }
  | { not: Expr }
  | { has: string };

// ------------------------------------------------------------------ operations

/** Target is `"Component.field"` on the entity currently being processed. */
export type Op =
  | { op: 'set'; target: string; value: Expr }
  | { op: 'add'; target: string; value: Expr }
  | { op: 'sub'; target: string; value: Expr }
  | { op: 'if'; cond: Expr; then: Op[]; else?: Op[] }
  | { op: 'createEntity'; components: Record<string, Record<string, Expr>> }
  | { op: 'deleteEntity' }
  | { op: 'addComponent'; component: string; values?: Record<string, Expr> }
  | { op: 'removeComponent'; component: string };

export interface SystemDef {
  name: string;
  /** Explicit execution order within a tick. Must be unique. */
  order: number;
  /** Runs once per entity that has all of these components (all entities if empty). */
  requires: string[];
  ops: Op[];
  enabled?: boolean;
  description?: string;
}

export interface EcsDefinitions {
  components: Record<string, ComponentDef>;
  systems: SystemDef[];
}

// ------------------------------------------------------------------ state

export type ComponentValue = Record<string, unknown>;

export interface EcsState {
  /** Completed ticks. */
  tick: number;
  /** Next entity number; entity ids are `e<number>` and never reused. */
  nextEntity: number;
  entities: Record<string, Record<string, ComponentValue>>;
}

// ------------------------------------------------------------------ inputs (commands)

export type EcsInput =
  | { kind: 'tick' }
  | { kind: 'createEntity'; components?: Record<string, ComponentValue> }
  | { kind: 'deleteEntity'; entity: string }
  | { kind: 'addComponent'; entity: string; component: string; values?: ComponentValue }
  | { kind: 'removeComponent'; entity: string; component: string }
  | { kind: 'setField'; entity: string; component: string; field: string; value: unknown };

// ------------------------------------------------------------------ events

/** `cause` is "input" for user edits or the system name for simulation changes. */
export type EcsEventPayload =
  | { type: 'EntityCreated'; entity: string; cause: string }
  | { type: 'EntityDeleted'; entity: string; cause: string }
  | { type: 'ComponentAdded'; entity: string; component: string; value: ComponentValue; cause: string }
  | { type: 'ComponentRemoved'; entity: string; component: string; cause: string }
  | { type: 'FieldSet'; entity: string; component: string; field: string; value: unknown; previous: unknown; cause: string }
  | { type: 'TickCompleted'; tick: number };

export function entityNumber(id: string): number {
  return Number(id.slice(1));
}

/** Deterministic entity order: numeric, not lexicographic (e2 before e10). */
export function sortedEntityIds(state: EcsState): string[] {
  return Object.keys(state.entities).sort((a, b) => entityNumber(a) - entityNumber(b));
}
