import { ConflictError, CorruptHistoryError, NotFoundError } from '../errors.js';
import type { EventRecord, NewEvent } from '../events/types.js';
import type { ExecutionModel } from '../execution/model.js';
import { checksum, deepClone, isValidNameOrThrow } from './util.js';
import type { BranchMeta, HistoryStores, SnapshotRecord } from '../../persistence/types.js';

export const MAIN_BRANCH = 'main';

/** A point in a branch's history: either an absolute sequence number or a logical tick. */
export type HistoryPoint = { seq: number } | { tick: number } | 'head';

interface Segment {
  branchId: string;
  /** Inclusive upper bound of events visible from this branch. */
  maxSeq: number;
}

/**
 * Per-branch tick index: for each distinct tick on the branch's own events, the last seq with
 * that tick. Ticks never decrease along a lineage, so lookups are binary searches.
 */
interface TickIndex {
  firstSeq: number;
  lastSeq: number;
  ticks: number[];
  lastSeqOfTick: number[];
}

/**
 * Snapshot-backed, branchable, append-only history for one project.
 * Model-independent: works with any ExecutionModel.
 */
export class History<Def, State> {
  private tickIndexes = new Map<string, TickIndex>();

  constructor(
    private readonly model: ExecutionModel<Def, State, unknown>,
    private readonly def: () => Def,
    private readonly stores: HistoryStores,
  ) {}

  // ---------------------------------------------------------------- branches

  async branches(): Promise<BranchMeta[]> {
    return this.stores.branches.list();
  }

  async branch(id: string): Promise<BranchMeta> {
    const b = await this.stores.branches.get(id);
    if (!b) throw new NotFoundError(`Unknown branch "${id}"`);
    return b;
  }

  /** Create a branch whose history equals `parentId` up to `atSeq`. The parent is never modified. */
  async fork(id: string, parentId: string, at: HistoryPoint = 'head', label?: string): Promise<BranchMeta> {
    isValidNameOrThrow(id, 'branch');
    if (await this.stores.branches.get(id)) throw new ConflictError(`Branch "${id}" already exists`);
    const parentSeq = await this.resolveSeq(parentId, at);
    const meta: BranchMeta = { id, parentId, parentSeq, ...(label ? { label } : {}) };
    await this.stores.branches.put(meta);
    return meta;
  }

  /** Root branch creation (used once per project). */
  async ensureMain(): Promise<void> {
    if (!(await this.stores.branches.get(MAIN_BRANCH))) {
      await this.stores.branches.put({ id: MAIN_BRANCH, parentId: null, parentSeq: 0 });
    }
  }

  async headSeq(branchId: string): Promise<number> {
    const b = await this.branch(branchId);
    const last = await this.stores.events.lastSeq(branchId);
    return last ?? b.parentSeq;
  }

  // ---------------------------------------------------------------- events

  /** All events visible on a branch (including inherited ones), in order, up to `maxSeq`. */
  async events(branchId: string, opts: { afterSeq?: number; maxSeq?: number } = {}): Promise<EventRecord[]> {
    const after = opts.afterSeq ?? 0;
    const segments = await this.lineage(branchId, opts.maxSeq ?? Number.MAX_SAFE_INTEGER);
    const out: EventRecord[] = [];
    for (const seg of segments) {
      if (seg.maxSeq <= after) continue;
      for (const e of await this.stores.events.read(seg.branchId, { afterSeq: after, maxSeq: seg.maxSeq })) out.push(e);
    }
    // Lineage segments are disjoint and ascending, but verify: history must be contiguous.
    for (let i = 0; i < out.length; i++) {
      const expected = after + i + 1;
      if (out[i]!.seq !== expected) {
        throw new CorruptHistoryError(`Expected seq ${expected} but found ${out[i]!.seq}`, `branch ${branchId}`);
      }
    }
    return out;
  }

  /** Append events produced from state at `expectedHead`. Rejects if the branch moved. */
  async append(branchId: string, expectedHead: number, events: NewEvent[], meta: { rev?: number } = {}): Promise<EventRecord[]> {
    const head = await this.headSeq(branchId);
    if (head !== expectedHead) {
      throw new ConflictError(`Branch "${branchId}" is at seq ${head}, expected ${expectedHead}`);
    }
    const records: EventRecord[] = events.map((e, i) => ({ ...e, seq: head + i + 1, branchId, ...(meta.rev !== undefined ? { rev: meta.rev } : {}) }));
    if (records.length > 0) {
      for (let i = 1; i < records.length; i++) {
        if (records[i]!.tick < records[i - 1]!.tick) throw new ConflictError('Event ticks must not decrease');
      }
      await this.stores.events.append(branchId, records);
    }
    return records;
  }

  // ---------------------------------------------------------------- positions

  /** Translate a history point into a sequence number on the branch lineage. */
  async resolveSeq(branchId: string, at: HistoryPoint): Promise<number> {
    const head = await this.headSeq(branchId);
    if (at === 'head') return head;
    if ('seq' in at) {
      if (!Number.isSafeInteger(at.seq) || at.seq < 0 || at.seq > head) {
        throw new NotFoundError(`Seq ${at.seq} is outside branch "${branchId}" (0..${head})`);
      }
      return at.seq;
    }
    // Tick T resolves to the last event whose tick <= T (edits made "at" tick T are included).
    if (!Number.isSafeInteger(at.tick) || at.tick < 0) throw new NotFoundError(`Invalid tick ${at.tick}`);
    let seq = 0;
    let maxTick = 0;
    for (const seg of await this.lineage(branchId, head)) {
      const idx = await this.tickIndex(seg.branchId);
      if (idx.ticks.length === 0 || seg.maxSeq < idx.firstSeq) continue;
      const visibleLast = Math.min(seg.maxSeq, idx.lastSeq);
      maxTick = Math.max(maxTick, idx.ticks[lowerBoundSeq(idx.lastSeqOfTick, visibleLast)]!);
      const k = upperBound(idx.ticks, at.tick) - 1; // last tick group <= T
      if (k >= 0) seq = Math.max(seq, Math.min(idx.lastSeqOfTick[k]!, visibleLast));
    }
    if (at.tick > maxTick) throw new NotFoundError(`Tick ${at.tick} has not been reached on branch "${branchId}"`);
    return seq;
  }

  /** Built lazily from the store; refreshed when the store has grown (e.g. after appends). */
  private async tickIndex(branchId: string): Promise<TickIndex> {
    const last = (await this.stores.events.lastSeq(branchId)) ?? 0;
    let idx = this.tickIndexes.get(branchId);
    if (idx && idx.lastSeq === last) return idx;
    const fresh = await this.stores.events.read(branchId, idx ? { afterSeq: idx.lastSeq } : {});
    if (!idx) idx = { firstSeq: fresh[0]?.seq ?? 0, lastSeq: 0, ticks: [], lastSeqOfTick: [] };
    for (const e of fresh) {
      if (idx.ticks.at(-1) === e.tick) idx.lastSeqOfTick[idx.lastSeqOfTick.length - 1] = e.seq;
      else {
        idx.ticks.push(e.tick);
        idx.lastSeqOfTick.push(e.seq);
      }
      idx.lastSeq = e.seq;
    }
    this.tickIndexes.set(branchId, idx);
    return idx;
  }

  // ---------------------------------------------------------------- reconstruction

  /**
   * State at a point = latest valid snapshot at or before it (searching the whole lineage)
   * + replay of the events after that snapshot.
   */
  async reconstruct(branchId: string, at: HistoryPoint = 'head'): Promise<{ state: State; seq: number; fromSnapshot: number }> {
    const seq = await this.resolveSeq(branchId, at);
    const snap = await this.latestSnapshot(branchId, seq);
    const state = snap ? deepClone(snap.state as State) : this.model.initialState(this.def());
    const base = snap?.seq ?? 0;
    this.applyAll(state, await this.events(branchId, { afterSeq: base, maxSeq: seq }), base, seq, branchId);
    return { state, seq, fromSnapshot: base };
  }

  /** Reconstruct ignoring all snapshots (used to verify snapshot correctness). */
  async replayFromScratch(branchId: string, at: HistoryPoint = 'head'): Promise<State> {
    const seq = await this.resolveSeq(branchId, at);
    const state = this.model.initialState(this.def());
    this.applyAll(state, await this.events(branchId, { maxSeq: seq }), 0, seq, branchId);
    return state;
  }

  private applyAll(state: State, events: EventRecord[], fromSeq: number, toSeq: number, branchId: string): void {
    const last = events.at(-1)?.seq ?? fromSeq;
    if (last !== toSeq) throw new CorruptHistoryError(`History ends at seq ${last} but seq ${toSeq} was expected`, `branch ${branchId}`);
    for (const e of events) this.model.apply(state, e);
  }

  // ---------------------------------------------------------------- snapshots

  async snapshot(branchId: string, at: HistoryPoint = 'head', knownState?: State): Promise<SnapshotRecord> {
    const seq = await this.resolveSeq(branchId, at);
    const state = knownState ?? (await this.reconstruct(branchId, { seq })).state;
    const rec: SnapshotRecord = {
      branchId,
      seq,
      tick: this.model.clockOf(state),
      checksum: checksum(state),
      state: deepClone(state),
    };
    await this.stores.snapshots.save(rec);
    return rec;
  }

  async snapshots(branchId: string): Promise<Array<Omit<SnapshotRecord, 'state'>>> {
    const out: Array<Omit<SnapshotRecord, 'state'>> = [];
    for (const seg of await this.lineage(branchId, Number.MAX_SAFE_INTEGER)) {
      for (const s of await this.stores.snapshots.list(seg.branchId)) if (s.seq <= seg.maxSeq) out.push(s);
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  private async latestSnapshot(branchId: string, seq: number): Promise<SnapshotRecord | undefined> {
    let best: { branchId: string; seq: number } | undefined;
    for (const seg of await this.lineage(branchId, seq)) {
      for (const s of await this.stores.snapshots.list(seg.branchId)) {
        if (s.seq <= seg.maxSeq && (!best || s.seq > best.seq)) best = s;
      }
    }
    if (!best) return undefined;
    const rec = await this.stores.snapshots.load(best.branchId, best.seq);
    if (checksum(rec.state) !== rec.checksum) {
      throw new CorruptHistoryError('Snapshot checksum mismatch', `snapshot ${best.branchId}@${best.seq}`);
    }
    return rec;
  }

  // ---------------------------------------------------------------- lineage

  /** Root-first list of branches whose events are visible from `branchId`, bounded by fork points. */
  private async lineage(branchId: string, maxSeq: number): Promise<Segment[]> {
    const segments: Segment[] = [];
    let current: BranchMeta | undefined = await this.branch(branchId);
    let bound = maxSeq;
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current.id)) throw new CorruptHistoryError(`Branch cycle at "${current.id}"`);
      seen.add(current.id);
      segments.unshift({ branchId: current.id, maxSeq: bound });
      if (current.parentId === null) break;
      bound = Math.min(bound, current.parentSeq);
      const parent: BranchMeta | undefined = await this.stores.branches.get(current.parentId);
      if (!parent) throw new CorruptHistoryError(`Branch "${current.id}" references missing parent "${current.parentId}"`);
      current = parent;
    }
    return segments;
  }
}


/** Index of the first element > x. */
function upperBound(sorted: number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the tick group containing seq (first group whose last seq >= seq). */
function lowerBoundSeq(lastSeqOfTick: number[], seq: number): number {
  let lo = 0;
  let hi = lastSeqOfTick.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lastSeqOfTick[mid]! < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
