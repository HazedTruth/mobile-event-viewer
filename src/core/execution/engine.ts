import { assertNoIssues, ConflictError, type Issue } from '../errors.js';
import type { EventRecord } from '../events/types.js';
import { History, type HistoryPoint, MAIN_BRANCH } from '../history/history.js';
import { validateProjectShape, type Project } from '../project/project.js';
import type { ProjectStores } from '../../persistence/types.js';
import type { ExecutionModel } from './model.js';
import type { ModelRegistry } from './registry.js';

export interface DispatchResult<State> {
  records: EventRecord[];
  state: State;
  seq: number;
  trace?: unknown[];
  /** Non-fatal problems, e.g. an automatic snapshot that could not be written. */
  warnings: string[];
}

/**
 * A project opened for execution: binds definitions, the execution model and history.
 * All state changes go through `dispatch`, which is transactional per input:
 * the model computes events on a private copy; only if that succeeds are the events appended.
 */
export class Engine<Def = unknown, State = unknown, Input = unknown> {
  readonly history: History<Def, State>;
  private heads = new Map<string, { seq: number; state: State }>();

  private constructor(
    private projectData: Project<Def>,
    readonly model: ExecutionModel<Def, State, Input>,
    private readonly stores: ProjectStores,
  ) {
    this.history = new History<Def, State>(model as ExecutionModel<Def, State, unknown>, () => this.projectData.definitions, stores);
  }

  /** Create a brand-new project in empty stores. */
  static async create<D, S, I>(project: Project<D>, registry: ModelRegistry, stores: ProjectStores): Promise<Engine<D, S, I>> {
    const model = Engine.checkProject<D, S, I>(project, registry);
    if ((await stores.branches.list()).length > 0) throw new ConflictError('Target storage already contains a project');
    await stores.project.save(project);
    const engine = new Engine<D, S, I>(project, model, stores);
    await engine.history.ensureMain();
    return engine;
  }

  static async open<D, S, I>(registry: ModelRegistry, stores: ProjectStores): Promise<Engine<D, S, I>> {
    const project = (await stores.project.load()) as Project<D>;
    const model = Engine.checkProject<D, S, I>(project, registry);
    const engine = new Engine<D, S, I>(project, model, stores);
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

  // ---------------------------------------------------------------- execution

  async dispatch(branchId: string, input: Input): Promise<DispatchResult<State>> {
    const head = await this.head(branchId);
    const result = this.model.step(this.projectData.definitions, head.state, input); // throws => nothing committed
    const records = await this.history.append(branchId, head.seq, result.events);
    const seq = head.seq + records.length;
    this.heads.set(branchId, { seq, state: result.state });

    const warnings: string[] = [];
    const every = this.projectData.config.snapshotEvery;
    const clock = this.model.clockOf(result.state);
    const crossed = records.some((r) => r.category === 'execution' && r.tick === clock) && every > 0 && clock % every === 0;
    if (crossed) {
      try {
        await this.history.snapshot(branchId, { seq }, result.state);
      } catch (err) {
        warnings.push(`automatic snapshot at seq ${seq} failed: ${(err as Error).message}`);
      }
    }
    return { records, state: result.state, seq, warnings, ...(result.trace ? { trace: result.trace } : {}) };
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
    if (cached && cached.seq === seq) return cached;
    const rebuilt = await this.history.reconstruct(branchId, { seq });
    const entry = { seq, state: rebuilt.state };
    this.heads.set(branchId, entry);
    return entry;
  }

  // ---------------------------------------------------------------- definitions

  /**
   * Replace definitions. Rejected unless they are valid and compatible with the head state of
   * every branch (e.g. removing a field still present on entities requires a migration).
   */
  async updateDefinitions(next: Def): Promise<void> {
    assertNoIssues(prefix(this.model.validateDefinitions(next), 'definitions'), 'Invalid definitions');
    const issues: Issue[] = [];
    for (const b of await this.history.branches()) {
      const { state } = await this.head(b.id);
      issues.push(...prefix(this.model.validateState(next, state), `branch ${b.id}`));
    }
    assertNoIssues(issues, 'Definition change is incompatible with existing state');
    await this.saveProject({ ...this.projectData, definitions: next });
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
