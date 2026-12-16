import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConflictError, CorruptHistoryError, NotFoundError } from '../../core/errors.js';
import type { EventRecord } from '../../core/events/types.js';
import { isValidName } from '../../core/ids.js';
import type { Project } from '../../core/project/project.js';
import { sliceBySeq, type BranchMeta, type BranchStore, type EventStore, type ProjectStore, type ProjectStores, type SeqRange, type SnapshotRecord, type SnapshotStore } from '../types.js';
import { appendDurable, writeFileAtomic } from './atomic.js';

/*
 * On-disk layout of a project directory:
 *
 *   project.json                     project definition (portable JSON)
 *   revisions/<rev>.json             archived definitions, one file per revision
 *   branches.json                    branch metadata
 *   events/<branch>.jsonl            append-only event log, one JSON record per line
 *   snapshots/<branch>/<seq>.json    line 1: header {branchId, seq, tick, checksum}; line 2: state
 *
 * Each append batch is written with a single write call; its last line carries `"commit": true`.
 * A trailing batch without a commit marker, an unparsable line, or a sequence gap is reported as
 * CorruptHistoryError: history is never silently truncated (see `mev fsck --repair`).
 *
 * The stores assume a single writer process per project directory and cache what they read.
 */

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundError(`${what} not found at ${path}`);
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new CorruptHistoryError(`${what} is not valid JSON: ${(err as Error).message}`, path);
  }
}

function safeBranch(id: string): string {
  if (!isValidName(id)) throw new CorruptHistoryError(`Refusing unsafe branch id "${id}"`);
  return id;
}

// ------------------------------------------------------------------ event logs

export interface LogInspection {
  records: EventRecord[];
  /** Byte length of the prefix that ends with the last committed batch. */
  committedBytes: number;
  totalBytes: number;
  /** First problem found, if any. */
  problem?: { message: string; line: number; /** true when everything after committedBytes is the only damage */ tailOnly: boolean };
}

/** Parse an event log, stopping at the first problem. Used by the store and by fsck. */
export function inspectEventLog(text: string, branchId: string): LogInspection {
  const records: EventRecord[] = [];
  let committed = 0;
  let committedBytes = 0;
  let offset = 0;
  let lineNo = 0;
  const totalBytes = Buffer.byteLength(text);
  const problem = (message: string, tailOnly: boolean) => ({ records: records.slice(0, committed), committedBytes, totalBytes, problem: { message, line: lineNo, tailOnly } });
  while (offset < text.length) {
    lineNo++;
    const nl = text.indexOf('\n', offset);
    if (nl < 0) return problem('last line is not newline-terminated (partial write?)', true);
    const line = text.slice(offset, nl);
    offset = nl + 1;
    let raw: EventRecord & { commit?: boolean };
    try {
      raw = JSON.parse(line);
    } catch {
      // A bad line followed only by more uncommitted data is tail damage; anything after it that parses is not.
      return problem('unparsable event record', isTailDamage(text.slice(offset)));
    }
    const prev = records.at(-1);
    if (prev && raw.seq !== prev.seq + 1) return problem(`sequence gap: ${prev.seq} -> ${raw.seq}`, false);
    if (raw.branchId !== branchId) return problem(`record belongs to branch "${raw.branchId}"`, false);
    const { commit, ...rec } = raw;
    records.push(rec);
    if (commit) {
      committed = records.length;
      committedBytes = Buffer.byteLength(text.slice(0, offset));
    }
  }
  if (committed < records.length) {
    lineNo++;
    return problem(`last ${records.length - committed} event(s) belong to an incomplete batch (interrupted write?)`, true);
  }
  return { records, committedBytes, totalBytes };
}

function isTailDamage(rest: string): boolean {
  for (const line of rest.split('\n')) {
    if (!line) continue;
    try {
      if ((JSON.parse(line) as { commit?: boolean }).commit) return false;
    } catch {}
  }
  return true;
}

export class FsEventStore implements EventStore {
  private cache = new Map<string, EventRecord[]>();
  constructor(private readonly dir: string) {}

  file(branchId: string) {
    return join(this.dir, 'events', `${safeBranch(branchId)}.jsonl`);
  }

  async read(branchId: string, range?: SeqRange): Promise<EventRecord[]> {
    return sliceBySeq(this.load(branchId), range);
  }

  private load(branchId: string): EventRecord[] {
    const cached = this.cache.get(branchId);
    if (cached) return cached;
    const path = this.file(branchId);
    if (!existsSync(path)) return [];
    const result = inspectEventLog(readFileSync(path, 'utf8'), branchId);
    if (result.problem) {
      const hint = result.problem.tailOnly ? '; "mev fsck --repair" can truncate the incomplete tail' : '';
      throw new CorruptHistoryError(`${result.problem.message}${hint}`, `${path}:${result.problem.line}`);
    }
    this.cache.set(branchId, result.records);
    return result.records;
  }

  async append(branchId: string, records: EventRecord[]): Promise<void> {
    if (records.length === 0) return;
    const existing = this.load(branchId);
    const last = existing.at(-1)?.seq;
    if (last !== undefined && records[0]!.seq !== last + 1) {
      throw new ConflictError(`Non-contiguous append to "${branchId}": last ${last}, got ${records[0]!.seq}`);
    }
    const data = records.map((r, i) => JSON.stringify(i === records.length - 1 ? { ...r, commit: true } : r)).join('\n') + '\n';
    appendDurable(this.file(branchId), data); // throws => cache untouched, caller sees failure
    for (const r of records) existing.push(r);
    this.cache.set(branchId, existing);
  }

  async lastSeq(branchId: string): Promise<number | undefined> {
    return this.load(branchId).at(-1)?.seq;
  }
}

// ------------------------------------------------------------------ snapshots

/** Read only the header line of a snapshot file. */
export function readSnapshotHeader(path: string): Omit<SnapshotRecord, 'state'> {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const nl = text.indexOf('\n');
    if (nl < 0) throw new CorruptHistoryError('Snapshot has no header line', path);
    try {
      return JSON.parse(text.slice(0, nl));
    } catch {
      throw new CorruptHistoryError('Snapshot header is not valid JSON', path);
    }
  } finally {
    closeSync(fd);
  }
}

export class FsSnapshotStore implements SnapshotStore {
  private lists = new Map<string, Array<Omit<SnapshotRecord, 'state'>>>();
  constructor(private readonly dir: string) {}
  branchDir(branchId: string) {
    return join(this.dir, 'snapshots', safeBranch(branchId));
  }
  async save(s: SnapshotRecord): Promise<void> {
    const { state, ...header } = s;
    writeFileAtomic(join(this.branchDir(s.branchId), `${s.seq}.json`), `${JSON.stringify(header)}\n${JSON.stringify(state)}\n`);
    this.lists.delete(s.branchId);
  }
  async list(branchId: string) {
    const cached = this.lists.get(branchId);
    if (cached) return cached.slice();
    const dir = this.branchDir(branchId);
    const list = existsSync(dir)
      ? readdirSync(dir)
          .filter((f) => /^\d+\.json$/.test(f))
          .map((f) => readSnapshotHeader(join(dir, f)))
          .sort((a, b) => a.seq - b.seq)
      : [];
    this.lists.set(branchId, list);
    return list.slice();
  }
  async load(branchId: string, seq: number): Promise<SnapshotRecord> {
    const path = join(this.branchDir(branchId), `${seq}.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundError(`Snapshot not found at ${path}`);
      throw err;
    }
    const nl = text.indexOf('\n');
    try {
      return { ...JSON.parse(text.slice(0, nl)), state: JSON.parse(text.slice(nl + 1)) };
    } catch {
      throw new CorruptHistoryError('Snapshot is not valid JSON', path);
    }
  }
}

// ------------------------------------------------------------------ branches & project

export class FsBranchStore implements BranchStore {
  private cache: BranchMeta[] | undefined;
  constructor(private readonly dir: string) {}
  private get file() {
    return join(this.dir, 'branches.json');
  }
  private readAll(): BranchMeta[] {
    if (this.cache) return this.cache;
    if (!existsSync(this.file)) return [];
    const data = readJson(this.file, 'Branch metadata') as { branches?: BranchMeta[] };
    if (!Array.isArray(data.branches)) throw new CorruptHistoryError('branches.json has no "branches" array', this.file);
    this.cache = data.branches;
    return this.cache;
  }
  async list() {
    return this.readAll().map((b) => ({ ...b }));
  }
  async get(id: string) {
    const b = this.readAll().find((x) => x.id === id);
    return b ? { ...b } : undefined;
  }
  async put(meta: BranchMeta) {
    const all = this.readAll().filter((b) => b.id !== meta.id);
    all.push({ ...meta });
    writeFileAtomic(this.file, JSON.stringify({ branches: all }, null, 2) + '\n');
    this.cache = all;
  }
}

export class FsProjectStore implements ProjectStore {
  constructor(private readonly dir: string) {}
  private get file() {
    return join(this.dir, 'project.json');
  }
  private revisionFile(rev: number) {
    return join(this.dir, 'revisions', `${rev}.json`);
  }
  async load(): Promise<Project> {
    return readJson(this.file, 'project.json') as Project;
  }
  async save(project: Project): Promise<void> {
    writeFileAtomic(this.file, JSON.stringify(project, null, 2) + '\n');
  }
  async saveRevision(rev: number, definitions: unknown): Promise<void> {
    writeFileAtomic(this.revisionFile(rev), JSON.stringify(definitions, null, 2) + '\n');
  }
  async loadRevision(rev: number): Promise<unknown | undefined> {
    const f = this.revisionFile(rev);
    return existsSync(f) ? readJson(f, `definitions revision ${rev}`) : undefined;
  }
  async listRevisions(): Promise<number[]> {
    const dir = join(this.dir, 'revisions');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => Number(f.slice(0, -5)))
      .sort((a, b) => a - b);
  }
}

export function fsStores(dir: string): ProjectStores {
  return {
    project: new FsProjectStore(dir),
    events: new FsEventStore(dir),
    snapshots: new FsSnapshotStore(dir),
    branches: new FsBranchStore(dir),
  };
}

export function isProjectDir(dir: string): boolean {
  return existsSync(join(dir, 'project.json'));
}
