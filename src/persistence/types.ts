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

/** Append-only event storage, one stream per branch. */
export interface EventStore {
  /** All events recorded on this branch (not inherited ones), ascending by seq. */
  read(branchId: string): Promise<EventRecord[]>;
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
}

export interface HistoryStores {
  events: EventStore;
  snapshots: SnapshotStore;
  branches: BranchStore;
}

export interface ProjectStores extends HistoryStores {
  project: ProjectStore;
}
