/**
 * Event categories (Plan.md §5). Only canonical categories are stored in history;
 * diagnostic traces are kept separately and may be pruned.
 */
export type EventCategory = 'project' | 'domain' | 'command' | 'execution' | 'mutation' | 'metadata';

/** An event produced by a model before it is assigned a position in history. */
export interface NewEvent<P = unknown> {
  type: string;
  category: EventCategory;
  /**
   * The logical tick this event belongs to. State "at tick T" is the result of every event
   * with tick <= T. ECS: setup edits are tick 0; all events of a tick's execution carry the
   * new tick number, so a partially executed tick is never visible at the previous tick.
   */
  tick: number;
  payload: P;
}

/** An event as recorded in history. Records are append-only and never modified in place. */
export interface EventRecord<P = unknown> extends NewEvent<P> {
  /** Position in the branch lineage. Starts at 1; seq 0 is the model's initial state. */
  seq: number;
  /** Branch the event was recorded on. */
  branchId: string;
  /** Definitions revision in effect when the event was produced (absent in pre-0.2 history). */
  rev?: number;
}
