import { assertNoIssues, ConflictError, type Issue } from '../errors.js';
import type { EventRecord, NewEvent } from '../events/types.js';
import { History, type HistoryPoint, MAIN_BRANCH } from '../history/history.js';
import { revisionOf, validateProjectShape, type Project } from '../project/project.js';
import type { ProjectStores } from '../../persistence/types.js';
import type { ExecutionModel } from './model.js';
import type { ModelRegistry } from './registry.js';

export interface DispatchResult<State> {
  records: EventRecord[];
  state: State;
  seq: number;
  /** Inputs that were applied and committed. */
  applied: number;
  trace?: unknown[];
  /** Non-fatal problems, e.g. an automatic snapshot that could not be written. */
  warnings: string[];
  /** Non-atomic batches only: the input that failed. Everything before it was committed. */
  failed?: { index: number; error: unknown };
}

export interface BatchOptions {
  /**
   * true (default): all inputs commit together or not at all.
   * false: commit the successful prefix and report the failing input in `failed`.
   */
  atomic?: boolean;
}

export interface EngineOptions {
  /** How many branch head states to keep in memory (least recently used are dropped). */
  headCacheSize?: number;
}

/**
 * A project opened for execution: binds definitions, the execution model and history.
 * All state changes go through `dispatch`/`dispatchBatch`: the model computes events from the
 * current head; only if that succeeds are the events appended (one durable write per batch).
 */
export class Engine<Def = unknown, State = unknown, Input = unknown> {
  readonly history: History<Def, State>;
  private heads = new Map<string, { seq: number; state: State }>();
  private readonly headCacheSize: number;

  private constructor(
    private projectData: Project<Def>,
    readonly model: ExecutionModel<Def, State, Input>,
    private readonly stores: ProjectStores,
    opts: EngineOptions,
  ) {
    this.history = new History<Def, State>(model as ExecutionModel<Def, State, unknown>, () => this.projectData.definitions, stores);
    this.headCacheSize = Math.max(1, opts.headCacheSize ?? 4);
  }

  /** Create a brand-new project in empty stores. */
  static async create<D, S, I>(project: Project<D>, registry: ModelRegistry, stores: ProjectStores, opts: EngineOptions = {}): Promise<Engine<D, S, I>> {
    const model = Engine.checkProject<D, S, I>(project, registry);
    if ((await stores.branches.list()).length > 0) throw new ConflictError('Target storage already contains a project');
    await stores.project.saveRevision(revisionOf(project), project.definitions);
    await stores.project.save(project);
    const engine = new Engine<D, S, I>(project, model, stores, opts);
    await engine.history.ensureMain();
    return engine;
  }

  static async open<D, S, I>(registry: ModelRegistry, stores: ProjectStores, opts: EngineOptions = {}): Promise<Engine<D, S, I>> {
    const project = (await stores.project.load()) as Project<D>;
    const model = Engine.checkProject<D, S, I>(project, registry);
    const engine = new Engine<D, S, I>(project, model, stores, opts);
    await engine.history.ensureMain();
    return engine;
  }

  /** Validate a project's shape and definitions; returns its execution model. */
  static checkProject<D, S, I>(project: Project<D>, registry: ModelRegistry): ExecutionModel<D, S, I> {
    assertNoIssues(validateProjectShape(project), 'Invalid project');
    const model = registry.get(project.model) as ExecutionModel<D, S, I>;
    assertNoIssues(prefix(model.validateDefinitions(project.definitions), 'definitions'), 'Invalid definitions');
    return model;
  }

  get project(): Readonly<Project<Def>> {
    return this.projectData;
  }

  get revision(): number {
    return revisionOf(this.projectData);
  }

  // ---------------------------------------------------------------- execution

  async dispatch(branchId: string, input: Input): Promise<DispatchResult<State>> {
    return this.dispatchBatch(branchId, [input]);
  }

  /** Apply several inputs and commit their events with a single append. */
  async dispatchBatch(branchId: string, inputs: Input[], opts: BatchOptions = {}): Promise<DispatchResult<State>> {
    const head = await this.head(branchId);
    const defs = this.projectData.definitions;
    const events: NewEvent[] = [];
    const boundaries: Array<{ count: number; state: State }> = [];
    const trace: unknown[] = [];
    let state = head.state;
    let failed: DispatchResult<State>['failed'];
    for (let i = 0; i < inputs.length; i++) {
      try {
        const r = this.model.step(defs, state, inputs[i]!); // never mutates `state`
        for (const e of r.events) events.push(e);
        if (r.trace) trace.push(...r.trace);
        state = r.state;
        boundaries.push({ count: events.length, state });
      } catch (error) {
        if (opts.atomic !== false || i === 0) throw error; // nothing committed
        failed = { index: i, error };
        break;
      }
    }

    const records = await this.history.append(branchId, head.seq, events, { rev: this.revision });
    const seq = head.seq + records.length;
    this.setHead(branchId, { seq, state });

    // Automatic snapshots at every clock value that is a multiple of snapshotEvery.
    const warnings: string[] = [];
    const every = this.projectData.config.snapshotEvery;
    let clock = this.model.clockOf(head.state);
    for (const b of boundaries) {
      const c = this.model.clockOf(b.state);
      if (every > 0 && c !== clock && c % every === 0) {
        try {
          await this.history.snapshot(branchId, { seq: head.seq + b.count }, b.state);
        } catch (err) {
          warnings.push(`automatic snapshot at seq ${head.seq + b.count} failed: ${(err as Error).message}`);
        }
      }
      clock = c;
    }
    return { records, state, seq, applied: boundaries.length, warnings, ...(trace.length ? { trace } : {}), ...(failed ? { failed } : {}) };
  }

  /** Current state of a branch (cached; reconstructed on first access). Do not mutate. */
  async state(branchId: string = MAIN_BRANCH, at: HistoryPoint = 'head'): Promise<State> {
    if (at === 'head') return (await this.head(branchId)).state;
    return (await this.history.reconstruct(branchId, at)).state;
  }

  async fork(id: string, parentId: string, at: HistoryPoint = 'head', label?: string) {
    return this.history.fork(id, parentId, at, label);
  }

  private async head(branchId: string): Promise<{ seq: number; state: State }> {
    const seq = await this.history.headSeq(branchId);
    const cached = this.heads.get(branchId);
    if (cached && cached.seq === seq) {
      this.setHead(branchId, cached); // mark as recently used
      return cached;
    }
    const rebuilt = await this.history.reconstruct(branchId, { seq });
    const entry = { seq, state: rebuilt.state };
    this.setHead(branchId, entry);
    return entry;
  }

  private setHead(branchId: string, entry: { seq: number; state: State }) {
    this.heads.delete(branchId);
    this.heads.set(branchId, entry);
    while (this.heads.size > this.headCacheSize) this.heads.delete(this.heads.keys().next().value!);
  }

  // ---------------------------------------------------------------- definitions

  /**
   * Replace definitions. Rejected unless they are valid and compatible with the head state of
   * every branch (e.g. removing a field still present on entities requires a migration).
   * Each accepted change creates a new definitions revision; events record the revision they
   * were produced under.
   */
  async updateDefinitions(next: Def): Promise<void> {
    assertNoIssues(prefix(this.model.validateDefinitions(next), 'definitions'), 'Invalid definitions');
    const issues: Issue[] = [];
    for (const b of await this.history.branches()) {
      const { state } = await this.head(b.id);
      issues.push(...prefix(this.model.validateState(next, state), `branch ${b.id}`));
    }
    assertNoIssues(issues, 'Definition change is incompatible with existing state');
    const revision = this.revision + 1;
    await this.stores.project.saveRevision(revision, next); // archive first: a crash leaves an unused revision, never a missing one
    await this.saveProject({ ...this.projectData, revision, definitions: next });
  }

  /** Definitions in effect at a revision (archived), falling back to current for the current revision. */
  async definitionsAt(rev: number): Promise<Def | undefined> {
    if (rev === this.revision) return this.projectData.definitions;
    return (await this.stores.project.loadRevision(rev)) as Def | undefined;
  }

  async rename(name: string): Promise<void> {
    await this.saveProject({ ...this.projectData, name });
  }

  private async saveProject(next: Project<Def>): Promise<void> {
    assertNoIssues(validateProjectShape(next), 'Invalid project');
    await this.stores.project.save(next);
    this.projectData = next;
  }
}

function prefix(issues: Issue[], p: string): Issue[] {
  return issues.map((i) => ({ ...i, path: i.path ? `${p}.${i.path}` : p }));
}
