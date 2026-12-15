import type { EventRecord } from '../core/events/types.js';
import type { Project } from '../core/project/project.js';

export interface BranchMeta {
  id: string;
  /** null only for the root branch ("main"). */
  parentId: string | null;
  /** Last parent seq visible from this branch. The branch's own events start at parentSeq + 1. */
  parentSeq: number;
  label?: string;
}

export interface SnapshotRecord {
  branchId: string;
  seq: number;
  tick: number;
  /** sha256 of the stable-stringified state; verified on load. */
  checksum: string;
  state: unknown;
}

/** Inclusive-exclusive seq window: events with afterSeq < seq <= maxSeq. */
export interface SeqRange {
  afterSeq?: number;
  maxSeq?: number;
}

/** Append-only event storage, one stream per branch. */
export interface EventStore {
  /** Events recorded on this branch (not inherited ones) within `range`, ascending by seq. */
  read(branchId: string, range?: SeqRange): Promise<EventRecord[]>;
  /** Append atomically: either all records become visible or none do. */
  append(branchId: string, records: EventRecord[]): Promise<void>;
  lastSeq(branchId: string): Promise<number | undefined>;
}

export interface SnapshotStore {
  save(snapshot: SnapshotRecord): Promise<void>;
  list(branchId: string): Promise<Array<Omit<SnapshotRecord, 'state'>>>;
  load(branchId: string, seq: number): Promise<SnapshotRecord>;
}

export interface BranchStore {
  list(): Promise<BranchMeta[]>;
  get(id: string): Promise<BranchMeta | undefined>;
  put(meta: BranchMeta): Promise<void>;
}

export interface ProjectStore {
  load(): Promise<Project>;
  save(project: Project): Promise<void>;
  /** Archive of every definitions revision, so history can be validated against its own schema. */
  saveRevision(rev: number, definitions: unknown): Promise<void>;
  loadRevision(rev: number): Promise<unknown | undefined>;
  listRevisions(): Promise<number[]>;
}

/** Records within a branch are contiguous, so a seq range maps directly to an index range. */
export function sliceBySeq<T extends { seq: number }>(records: T[], range: SeqRange = {}): T[] {
  if (records.length === 0) return [];
  const first = records[0]!.seq;
  const from = range.afterSeq === undefined ? 0 : Math.max(0, range.afterSeq - first + 1);
  const to = range.maxSeq === undefined ? records.length : Math.max(0, Math.min(records.length, range.maxSeq - first + 1));
  return from >= to ? [] : records.slice(from, to);
}

export interface HistoryStores {
  events: EventStore;
  snapshots: SnapshotStore;
  branches: BranchStore;
}

export interface ProjectStores extends HistoryStores {
  project: ProjectStore;
}
