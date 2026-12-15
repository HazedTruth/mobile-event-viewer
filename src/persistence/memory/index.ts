import { ConflictError, NotFoundError } from '../../core/errors.js';
import type { EventRecord } from '../../core/events/types.js';
import { deepClone } from '../../core/json.js';
import type { Project } from '../../core/project/project.js';
import { sliceBySeq, type BranchMeta, type BranchStore, type EventStore, type ProjectStore, type ProjectStores, type SeqRange, type SnapshotRecord, type SnapshotStore } from '../types.js';

/** In-memory stores for tests and ephemeral sessions. Values are cloned on the way in and out. */
export class MemoryEventStore implements EventStore {
  private streams = new Map<string, EventRecord[]>();
  async read(branchId: string, range?: SeqRange): Promise<EventRecord[]> {
    return deepClone(sliceBySeq(this.streams.get(branchId) ?? [], range));
  }
  async append(branchId: string, records: EventRecord[]): Promise<void> {
    const stream = this.streams.get(branchId) ?? [];
    const last = stream.at(-1)?.seq;
    if (last !== undefined && records[0] && records[0].seq !== last + 1) {
      throw new ConflictError(`Non-contiguous append to "${branchId}": last ${last}, got ${records[0].seq}`);
    }
    this.streams.set(branchId, [...stream, ...deepClone(records)]);
  }
  async lastSeq(branchId: string): Promise<number | undefined> {
    return this.streams.get(branchId)?.at(-1)?.seq;
  }
}

export class MemorySnapshotStore implements SnapshotStore {
  private snaps = new Map<string, SnapshotRecord>();
  async save(s: SnapshotRecord): Promise<void> {
    this.snaps.set(`${s.branchId}@${s.seq}`, deepClone(s));
  }
  async list(branchId: string) {
    return [...this.snaps.values()]
      .filter((s) => s.branchId === branchId)
      .map(({ state: _state, ...meta }) => meta)
      .sort((a, b) => a.seq - b.seq);
  }
  async load(branchId: string, seq: number): Promise<SnapshotRecord> {
    const s = this.snaps.get(`${branchId}@${seq}`);
    if (!s) throw new NotFoundError(`No snapshot ${branchId}@${seq}`);
    return deepClone(s);
  }
}

export class MemoryBranchStore implements BranchStore {
  private map = new Map<string, BranchMeta>();
  async list() {
    return [...this.map.values()].map((b) => ({ ...b }));
  }
  async get(id: string) {
    const b = this.map.get(id);
    return b ? { ...b } : undefined;
  }
  async put(meta: BranchMeta) {
    this.map.set(meta.id, { ...meta });
  }
}

export class MemoryProjectStore implements ProjectStore {
  private revisions = new Map<number, unknown>();
  constructor(private project?: Project) {}
  async saveRevision(rev: number, definitions: unknown): Promise<void> {
    this.revisions.set(rev, deepClone(definitions));
  }
  async loadRevision(rev: number): Promise<unknown | undefined> {
    return this.revisions.has(rev) ? deepClone(this.revisions.get(rev)) : undefined;
  }
  async listRevisions(): Promise<number[]> {
    return [...this.revisions.keys()].sort((a, b) => a - b);
  }
  async load(): Promise<Project> {
    if (!this.project) throw new NotFoundError('No project stored');
    return deepClone(this.project);
  }
  async save(project: Project): Promise<void> {
    this.project = deepClone(project);
  }
}

export function memoryStores(project?: Project): ProjectStores {
  return {
    project: new MemoryProjectStore(project),
    events: new MemoryEventStore(),
    snapshots: new MemorySnapshotStore(),
    branches: new MemoryBranchStore(),
  };
}
