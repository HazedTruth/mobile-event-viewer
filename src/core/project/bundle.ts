import { CorruptHistoryError, SdeError, ValidationError, assertNoIssues, type Issue } from '../errors.js';
import type { EventRecord } from '../events/types.js';
import { Engine } from '../execution/engine.js';
import type { ModelRegistry } from '../execution/registry.js';
import { MAIN_BRANCH } from '../history/history.js';
import { newProjectId } from '../ids.js';
import { deepClone, deepEqual, isPlainObject } from '../json.js';
import { memoryStores } from '../../persistence/memory/index.js';
import type { BranchMeta, ProjectStores } from '../../persistence/types.js';
import { revisionOf, type Project } from './project.js';

export const BUNDLE_FORMAT = 'sde-project-bundle';
export const BUNDLE_VERSION = 1;

/** Portable single-file export: definitions + full branch/event history. Snapshots are rebuilt on import. */
export interface ProjectBundle {
  format: typeof BUNDLE_FORMAT;
  formatVersion: number;
  project: Project;
  branches: BranchMeta[];
  events: Record<string, EventRecord[]>;
  /** Archived definitions by revision (optional for bundles from v0.1). */
  revisions?: Record<string, unknown>;
}

export async function exportBundle(stores: ProjectStores): Promise<ProjectBundle> {
  const project = await stores.project.load();
  const branches = (await stores.branches.list()).sort((a, b) => a.id.localeCompare(b.id));
  const events: Record<string, EventRecord[]> = {};
  for (const b of branches) events[b.id] = await stores.events.read(b.id);
  const revisions: Record<string, unknown> = {};
  for (const rev of await stores.project.listRevisions()) revisions[rev] = await stores.project.loadRevision(rev);
  return { format: BUNDLE_FORMAT, formatVersion: BUNDLE_VERSION, project, branches, events, revisions };
}

/**
 * Validate a bundle completely (definitions, branch graph, contiguous history, replay of every
 * branch, resulting state against definitions) in memory, and only then write it to `target`.
 */
export async function importBundle(
  input: unknown,
  registry: ModelRegistry,
  target: ProjectStores,
  opts: { newId?: boolean; name?: string } = {},
): Promise<Engine> {
  const bundle = checkBundleShape(input);
  const project: Project = { ...deepClone(bundle.project), ...(opts.newId ? { id: newProjectId() } : {}), ...(opts.name ? { name: opts.name } : {}) };
  Engine.checkProject(project, registry);

  const order = topoSortBranches(bundle.branches);
  const model = registry.get(project.model);
  const issues: Issue[] = [];

  // Every archived revision must itself be valid; the current one must match the project.
  const currentRev = revisionOf(project);
  const revisions = new Map<number, unknown>([[currentRev, project.definitions]]);
  for (const [key, defs] of Object.entries(bundle.revisions ?? {})) {
    const rev = Number(key);
    if (!Number.isSafeInteger(rev) || rev < 1 || rev > currentRev) {
      issues.push({ path: `revisions.${key}`, message: `invalid revision (project is at revision ${currentRev})` });
      continue;
    }
    if (rev === currentRev) {
      if (!deepEqual(defs, project.definitions)) issues.push({ path: `revisions.${key}`, message: 'differs from the project definitions' });
      continue;
    }
    issues.push(...model.validateDefinitions(defs).map((i) => ({ ...i, path: `revisions.${key}.${i.path}` })));
    revisions.set(rev, defs);
  }
  assertNoIssues(issues, 'Bundle definitions are invalid');

  const scratch = memoryStores();
  await loadInto(scratch, project, order, bundle.events, revisions);
  const engine = await Engine.open(registry, scratch);
  for (const b of order) {
    for (const ev of bundle.events[b.id] ?? []) {
      // Validate each event against the definitions it was produced under.
      const defs = ev.rev === undefined ? project.definitions : revisions.get(ev.rev);
      if (defs === undefined) {
        issues.push({ path: `events.${b.id}#${ev.seq}.rev`, message: `definitions revision ${ev.rev} is not in the bundle` });
        continue;
      }
      issues.push(...engine.model.validateEvent(defs, ev).map((i) => ({ ...i, path: `events.${b.id}#${ev.seq}.${i.path}` })));
    }
    try {
      const state = await engine.history.replayFromScratch(b.id);
      issues.push(...engine.model.validateState(project.definitions, state).map((i) => ({ ...i, path: `branch ${b.id}.${i.path}` })));
    } catch (err) {
      if (!(err instanceof SdeError)) throw err;
      issues.push({ path: `branch ${b.id}`, message: `history does not replay: ${err.message}` });
    }
  }
  assertNoIssues(issues, 'Bundle history is invalid');

  if ((await target.branches.list()).length > 0) throw new ValidationError([{ path: '', message: 'target already contains a project' }], 'Cannot import');
  await loadInto(target, project, order, bundle.events, revisions);
  const imported = await Engine.open(registry, target);
  for (const b of order) await imported.history.snapshot(b.id);
  return imported;
}

async function loadInto(stores: ProjectStores, project: Project, branches: BranchMeta[], events: Record<string, EventRecord[]>, revisions: Map<number, unknown>) {
  for (const [rev, defs] of revisions) await stores.project.saveRevision(rev, defs);
  await stores.project.save(project);
  for (const b of branches) await stores.branches.put(b);
  for (const b of branches) {
    const recs = events[b.id] ?? [];
    if (recs.length) await stores.events.append(b.id, recs);
  }
}

function checkBundleShape(input: unknown): ProjectBundle {
  const issues: Issue[] = [];
  if (!isPlainObject(input)) throw new ValidationError([{ path: '', message: 'bundle must be a JSON object' }], 'Invalid bundle');
  if (input.format !== BUNDLE_FORMAT) issues.push({ path: 'format', message: `expected "${BUNDLE_FORMAT}"` });
  if (input.formatVersion !== BUNDLE_VERSION) issues.push({ path: 'formatVersion', message: `unsupported bundle version ${String(input.formatVersion)}` });
  if (!Array.isArray(input.branches)) issues.push({ path: 'branches', message: 'must be an array' });
  if (!isPlainObject(input.events)) issues.push({ path: 'events', message: 'must be an object of branch -> events' });
  if (input.revisions !== undefined && !isPlainObject(input.revisions)) issues.push({ path: 'revisions', message: 'must be an object of revision -> definitions' });
  assertNoIssues(issues, 'Invalid bundle');
  const b = input as unknown as ProjectBundle;
  for (const [branch, recs] of Object.entries(b.events)) {
    if (!Array.isArray(recs)) issues.push({ path: `events.${branch}`, message: 'must be an array' });
    else
      recs.forEach((r, i) => {
        if (!isPlainObject(r) || !Number.isSafeInteger(r.seq) || r.branchId !== branch || typeof r.type !== 'string' || !Number.isSafeInteger(r.tick)) {
          issues.push({ path: `events.${branch}[${i}]`, message: 'malformed event record' });
        }
      });
  }
  assertNoIssues(issues, 'Invalid bundle');
  return b;
}

/** Parents before children; verifies the graph is a tree rooted at main. */
function topoSortBranches(branches: BranchMeta[]): BranchMeta[] {
  const byId = new Map(branches.map((b) => [b.id, b]));
  const main = byId.get(MAIN_BRANCH);
  if (!main || main.parentId !== null) throw new CorruptHistoryError('Bundle must contain a root "main" branch');
  const out: BranchMeta[] = [];
  const done = new Set<string>();
  const visit = (b: BranchMeta, stack: Set<string>) => {
    if (done.has(b.id)) return;
    if (stack.has(b.id)) throw new CorruptHistoryError(`Branch cycle at "${b.id}"`);
    if (b.parentId !== null) {
      const parent = byId.get(b.parentId);
      if (!parent) throw new CorruptHistoryError(`Branch "${b.id}" references missing parent "${b.parentId}"`);
      visit(parent, new Set([...stack, b.id]));
    } else if (b.id !== MAIN_BRANCH) throw new CorruptHistoryError(`Only "main" may be a root branch (found "${b.id}")`);
    done.add(b.id);
    out.push(b);
  };
  for (const b of branches) visit(b, new Set());
  return out;
}
