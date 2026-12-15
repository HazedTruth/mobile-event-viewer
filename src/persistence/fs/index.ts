import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConflictError, CorruptHistoryError, NotFoundError } from '../../core/errors.js';
import type { EventRecord } from '../../core/events/types.js';
import { isValidName } from '../../core/ids.js';
import type { Project } from '../../core/project/project.js';
import type { BranchMeta, BranchStore, EventStore, ProjectStore, ProjectStores, SnapshotRecord, SnapshotStore } from '../types.js';
import { appendDurable, writeFileAtomic } from './atomic.js';

/*
 * On-disk layout of a project directory:
 *
 *   project.json                 project definition (portable JSON)
 *   branches.json                branch metadata
 *   events/<branch>.jsonl        append-only event log, one JSON record per line
 *   snapshots/<branch>/<seq>.json
 *
 * Each append batch (one dispatched input) is written with a single write call; its last line
 * carries `"commit": true`. A trailing batch without a commit marker, an unparsable line, or a
 * sequence gap is reported as CorruptHistoryError: history is never silently truncated.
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

export class FsEventStore implements EventStore {
  private cache = new Map<string, EventRecord[]>();
  constructor(private readonly dir: string) {}

  private file(branchId: string) {
    return join(this.dir, 'events', `${safeBranch(branchId)}.jsonl`);
  }

  async read(branchId: string): Promise<EventRecord[]> {
    return this.load(branchId).slice();
  }

  private load(branchId: string): EventRecord[] {
    const cached = this.cache.get(branchId);
    if (cached) return cached;
    const path = this.file(branchId);
    if (!existsSync(path)) return [];
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n');
    const records: EventRecord[] = [];
    let uncommitted = 0;
    lines.forEach((line, i) => {
      if (line === '') {
        if (i !== lines.length - 1) throw new CorruptHistoryError('Empty line in event log', `${path}:${i + 1}`);
        return;
      }
      let raw: EventRecord & { commit?: boolean };
      try {
        raw = JSON.parse(line);
      } catch {
        throw new CorruptHistoryError('Unparsable event record (partial write?)', `${path}:${i + 1}`);
      }
      const prev = records.at(-1);
      if (prev && raw.seq !== prev.seq + 1) throw new CorruptHistoryError(`Sequence gap: ${prev.seq} -> ${raw.seq}`, `${path}:${i + 1}`);
      if (raw.branchId !== branchId) throw new CorruptHistoryError(`Record belongs to branch "${raw.branchId}"`, `${path}:${i + 1}`);
      const { commit, ...rec } = raw;
      records.push(rec);
      uncommitted = commit ? 0 : uncommitted + 1;
    });
    if (text.length > 0 && !text.endsWith('\n')) throw new CorruptHistoryError('Event log does not end with a newline (partial write?)', path);
    if (uncommitted > 0) throw new CorruptHistoryError(`Last ${uncommitted} event(s) belong to an incomplete batch (interrupted write?)`, path);
    this.cache.set(branchId, records);
    return records;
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
    this.cache.set(branchId, [...existing, ...records]);
  }

  async lastSeq(branchId: string): Promise<number | undefined> {
    return this.load(branchId).at(-1)?.seq;
  }
}

export class FsSnapshotStore implements SnapshotStore {
  constructor(private readonly dir: string) {}
  private branchDir(branchId: string) {
    return join(this.dir, 'snapshots', safeBranch(branchId));
  }
  async save(s: SnapshotRecord): Promise<void> {
    writeFileAtomic(join(this.branchDir(s.branchId), `${s.seq}.json`), JSON.stringify(s));
  }
  async list(branchId: string) {
    const dir = this.branchDir(branchId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => {
        const { state: _s, ...meta } = readJson(join(dir, f), 'Snapshot') as SnapshotRecord;
        return meta;
      })
      .sort((a, b) => a.seq - b.seq);
  }
  async load(branchId: string, seq: number): Promise<SnapshotRecord> {
    return readJson(join(this.branchDir(branchId), `${seq}.json`), 'Snapshot') as SnapshotRecord;
  }
}

export class FsBranchStore implements BranchStore {
  constructor(private readonly dir: string) {}
  private get file() {
    return join(this.dir, 'branches.json');
  }
  private readAll(): BranchMeta[] {
    if (!existsSync(this.file)) return [];
    const data = readJson(this.file, 'Branch metadata') as { branches?: BranchMeta[] };
    if (!Array.isArray(data.branches)) throw new CorruptHistoryError('branches.json has no "branches" array', this.file);
    return data.branches;
  }
  async list() {
    return this.readAll();
  }
  async get(id: string) {
    return this.readAll().find((b) => b.id === id);
  }
  async put(meta: BranchMeta) {
    const all = this.readAll().filter((b) => b.id !== meta.id);
    all.push(meta);
    writeFileAtomic(this.file, JSON.stringify({ branches: all }, null, 2) + '\n');
  }
}

export class FsProjectStore implements ProjectStore {
  constructor(private readonly dir: string) {}
  private get file() {
    return join(this.dir, 'project.json');
  }
  async load(): Promise<Project> {
    return readJson(this.file, 'project.json') as Project;
  }
  async save(project: Project): Promise<void> {
    writeFileAtomic(this.file, JSON.stringify(project, null, 2) + '\n');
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
