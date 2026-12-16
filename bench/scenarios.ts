import { exportBundle, importBundle, type ProjectBundle } from '../src/core/project/bundle.js';
import { Engine } from '../src/core/execution/engine.js';
import type { NewEvent } from '../src/core/events/types.js';
import { createProject } from '../src/core/project/project.js';
import { movementDefinitions, runTicks, type EcsEngine } from '../src/app/demo.js';
import { defaultRegistry } from '../src/models/index.js';
import { fsStores } from '../src/persistence/fs/index.js';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';

export interface ScenarioContext {
  /** The measured operation. */
  run(): Promise<void>;
  /** Untimed preparation before every sample. */
  beforeEach?(): Promise<void>;
  teardown?(): Promise<void>;
  /** How many logical operations `run` performs; reported stats are per operation. */
  opsPerSample?: number;
}

export interface Scenario {
  /** Stable name: results are compared across runs by name. Don't rename casually. */
  name: string;
  description: string;
  /** Plan.md §8 target in ms per operation, where one applies. */
  target?: number;
  setup(env: { dir: string; scale: number }): Promise<ScenarioContext>;
}

const registry = defaultRegistry();
const ENTITIES = 10_000;
/** With 10k entities: 30k setup events + 5 ticks × 20k = ~130k events. */
const HISTORY_TICKS = 5;

async function newProject(dir: string, snapshotEvery = 0): Promise<EcsEngine> {
  const project = createProject('bench', 'ecs', movementDefinitions, { snapshotEvery });
  return (await Engine.create(project, registry, fsStores(dir))) as EcsEngine;
}

const reopen = async (dir: string) => (await Engine.open(registry, fsStores(dir))) as EcsEngine;

/**
 * Seed n moving entities in one appended batch. This bypasses dispatch on purpose so that
 * setup stays fast and identical regardless of command-path performance.
 */
async function seed(engine: EcsEngine, n: number): Promise<void> {
  const events: NewEvent[] = [];
  for (let i = 1; i <= n; i++) {
    const entity = `e${i}`;
    events.push({ type: 'EntityCreated', category: 'mutation', tick: 0, payload: { entity, cause: 'input' } });
    events.push({ type: 'ComponentAdded', category: 'mutation', tick: 0, payload: { entity, component: 'Position', value: { x: i, y: 0 }, cause: 'input' } });
    events.push({ type: 'ComponentAdded', category: 'mutation', tick: 0, payload: { entity, component: 'Velocity', value: { dx: 1, dy: (i % 7) - 3 }, cause: 'input' } });
  }
  await engine.history.append('main', await engine.history.headSeq('main'), events);
}

/** A project with `n` entities and HISTORY_TICKS executed ticks; optional snapshot at mid-history. */
async function world(dir: string, scale: number, opts: { ticks?: number; snapshotAtTick?: number } = {}): Promise<EcsEngine> {
  const e = await newProject(dir);
  await seed(e, Math.max(1, Math.round(ENTITIES * scale)));
  await runTicks(e, 'main', opts.ticks ?? 0);
  if (opts.snapshotAtTick !== undefined) await e.history.snapshot('main', { tick: opts.snapshotAtTick });
  return e;
}

export const scenarios: Scenario[] = [
  {
    name: 'command.set-field@10k',
    description: 'one setField command on a 10k-entity world (fs store, includes fsync)',
    target: 50,
    async setup({ dir, scale }) {
      const e = await world(dir, scale);
      let v = 0;
      return {
        opsPerSample: 20,
        async run() {
          for (let i = 0; i < 20; i++) await e.dispatch('main', { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dx', value: ++v });
        },
      };
    },
  },
  {
    name: 'command.create-entity@10k',
    description: 'one createEntity command on a 10k-entity world',
    target: 50,
    async setup({ dir, scale }) {
      const e = await world(dir, scale);
      return {
        opsPerSample: 20,
        async run() {
          for (let i = 0; i < 20; i++) await e.dispatch('main', { kind: 'createEntity', components: { Position: { x: 1, y: 1 } } });
        },
      };
    },
  },
  {
    name: 'setup.sequential-creates@2k',
    description: '2k createEntity commands from an empty project (bulk editing cost)',
    async setup({ dir, scale }) {
      const n = Math.max(1, Math.round(2000 * scale));
      let e: EcsEngine;
      let k = 0;
      return {
        opsPerSample: n,
        async beforeEach() {
          const d = join(dir, `p${k++}`);
          mkdirSync(d);
          e = await newProject(d);
        },
        async run() {
          for (let i = 0; i < n; i++) await e.dispatch('main', { kind: 'createEntity', components: { Position: { x: i, y: 0 }, Velocity: { dx: 1, dy: 1 } } });
        },
      };
    },
  },
  {
    name: 'setup.batched-creates@2k',
    description: '2k createEntity inputs in one dispatchBatch (one durable append)',
    async setup({ dir, scale }) {
      const n = Math.max(1, Math.round(2000 * scale));
      let e: EcsEngine;
      let k = 0;
      return {
        opsPerSample: n,
        async beforeEach() {
          const d = join(dir, `p${k++}`);
          mkdirSync(d);
          e = await newProject(d);
        },
        async run() {
          await e.dispatchBatch('main', Array.from({ length: n }, (_, i) => ({ kind: 'createEntity' as const, components: { Position: { x: i, y: 0 }, Velocity: { dx: 1, dy: 1 } } })));
        },
      };
    },
  },
  {
    name: 'run.100-ticks@1k',
    description: '`mev run --ticks 100` equivalent on 1k entities (chunked batches); reported per tick',
    async setup({ dir, scale }) {
      const e = await world(dir, scale / 10);
      return { opsPerSample: 100, run: () => runTicks(e, 'main', 100).then(() => {}) };
    },
  },
  {
    name: 'tick@1k',
    description: 'one tick of MovementSystem over 1k entities',
    async setup({ dir, scale }) {
      const e = await world(dir, scale / 10);
      return { opsPerSample: 5, run: () => runTicks(e, 'main', 5).then(() => {}) };
    },
  },
  {
    name: 'tick@10k',
    description: 'one tick of MovementSystem over 10k entities (20k events)',
    async setup({ dir, scale }) {
      const e = await world(dir, scale);
      return { run: () => runTicks(e, 'main', 1).then(() => {}) };
    },
  },
  {
    name: 'snapshot.create@10k',
    description: 'snapshot the head of a 10k-entity world',
    target: 2000,
    async setup({ dir, scale }) {
      const e = await world(dir, scale, { ticks: 1 });
      return { run: () => e.history.snapshot('main').then(() => {}) };
    },
  },
  {
    name: 'restore.open+head@130k-events',
    description: 'open project from disk and reconstruct head (snapshot at tick 3 + 2 ticks of events)',
    target: 2000,
    async setup({ dir, scale }) {
      await world(dir, scale, { ticks: HISTORY_TICKS, snapshotAtTick: 3 });
      return { run: async () => void (await (await reopen(dir)).state('main')) };
    },
  },
  {
    name: 'restore.at-tick@130k-events',
    description: 'reconstruct an arbitrary historical tick (no snapshot before it) on an open project',
    target: 2000,
    async setup({ dir, scale }) {
      const e = await world(dir, scale, { ticks: HISTORY_TICKS, snapshotAtTick: 4 });
      return { run: async () => void (await e.history.reconstruct('main', { tick: 2 })) };
    },
  },
  {
    name: 'replay.full@130k-events',
    description: 'replay the entire history from the initial state, ignoring snapshots',
    async setup({ dir, scale }) {
      const e = await world(dir, scale, { ticks: HISTORY_TICKS });
      return { run: async () => void (await e.history.replayFromScratch('main')) };
    },
  },
  {
    name: 'branch.fork+5-ticks@10k',
    description: 'fork at tick 2 of 5 and run 5 ticks on the new branch',
    async setup({ dir, scale }) {
      const e = await world(dir, scale, { ticks: HISTORY_TICKS, snapshotAtTick: 2 });
      let k = 0;
      return {
        async run() {
          const b = `b${k++}`;
          await e.fork(b, 'main', { tick: 2 });
          await runTicks(e, b, 5);
        },
      };
    },
  },
  {
    name: 'bundle.export@130k-events',
    description: 'export project + full history to a bundle (in memory, plus JSON.stringify)',
    target: 5000,
    async setup({ dir, scale }) {
      await world(dir, scale, { ticks: HISTORY_TICKS });
      return { run: async () => void JSON.stringify(await exportBundle(fsStores(dir))) };
    },
  },
  {
    name: 'bundle.import@130k-events',
    description: 'validate and import a bundle (full replay + per-event validation + write)',
    target: 5000,
    async setup({ dir, scale }) {
      const src = join(dir, 'src');
      mkdirSync(src);
      await world(src, scale, { ticks: HISTORY_TICKS });
      const bundle: ProjectBundle = JSON.parse(JSON.stringify(await exportBundle(fsStores(src))));
      const target = join(dir, 'dst');
      return {
        async beforeEach() {
          rmSync(target, { recursive: true, force: true });
        },
        run: async () => void (await importBundle(bundle, registry, fsStores(target))),
      };
    },
  },
];
