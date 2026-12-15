import type { Issue } from '../errors.js';
import type { NewEvent } from '../events/types.js';

/** Output of one step: the events to commit and the state they produce. */
export interface StepResult<State> {
  events: NewEvent[];
  /** State after applying `events` to the input state. Must equal replaying the events. */
  state: State;
  /** Optional diagnostic trace (not canonical history). */
  trace?: unknown[];
}

/**
 * The contract every execution paradigm implements (ECS, state machines, event-sourced
 * aggregates, UI models, ...). The history, persistence and project layers only depend
 * on this interface.
 *
 * Rules:
 * - `step` must be deterministic: same definitions + state + input => same events.
 * - `step` must not mutate `state`; it works on its own copy.
 * - `step` throws ExecutionError / ValidationError instead of returning partial results.
 * - `apply` mutates `state` in place and must not consult definitions that could change the
 *   outcome: replaying recorded events is what makes history reproducible.
 */
export interface ExecutionModel<Def = unknown, State = unknown, Input = unknown> {
  /** Stable identifier stored in project files, e.g. "ecs". */
  readonly id: string;
  validateDefinitions(def: Def): Issue[];
  initialState(def: Def): State;
  step(def: Def, state: State, input: Input): StepResult<State>;
  apply(state: State, event: NewEvent): void;
  /** Logical clock value of a state (ticks for ECS). */
  clockOf(state: State): number;
  /**
   * Validate a state against definitions. Used on import and to check that a definition
   * change is compatible with existing state on every branch.
   */
  validateState(def: Def, state: State): Issue[];
  /**
   * Validate a single recorded event against definitions (used when importing history, so a
   * bad intermediate value is caught even if later events overwrite it).
   */
  validateEvent(def: Def, event: NewEvent): Issue[];
}
