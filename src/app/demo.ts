import { Engine } from '../core/execution/engine.js';
import { deepEqual, diffJson, type DiffEntry } from '../core/json.js';
import { createProject } from '../core/project/project.js';
import { defaultRegistry } from '../models/index.js';
import type { EcsDefinitions, EcsInput, EcsState } from '../models/ecs/types.js';
import { runEcsTicks } from '../models/ecs/run.js';
import type { ProjectStores } from '../persistence/types.js';

/** The Plan.md §2.7 / §10 example: a Player with Position and Velocity moved by MovementSystem. */
export const movementDefinitions: EcsDefinitions = {
  components: {
    Position: { fields: { x: 'number', y: 'number' } },
    Velocity: { fields: { dx: 'number', dy: 'number' } },
  },
  systems: [
    {
      name: 'MovementSystem',
      order: 10,
      requires: ['Position', 'Velocity'],
      ops: [
        { op: 'add', target: 'Position.x', value: { ref: 'Velocity.dx' } },
        { op: 'add', target: 'Position.y', value: { ref: 'Velocity.dy' } },
      ],
    },
  ],
};

export type EcsEngine = Engine<EcsDefinitions, EcsState, EcsInput>;

/** Run ticks (batched) and return the new head state; throws if a tick fails. */
export async function runTicks(engine: EcsEngine, branch: string, ticks: number): Promise<EcsState> {
  const r = await runEcsTicks(engine, branch, ticks);
  if (r.error) throw r.error;
  return r.state;
}

export interface DemoCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DemoReport {
  steps: string[];
  checks: DemoCheck[];
  diff: DiffEntry[];
  ok: boolean;
}

/** Plan.md §10 "First Technical Proof of Concept", end to end, on the given (empty) storage. */
export async function runDemo(stores: ProjectStores, log: (line: string) => void = () => {}): Promise<DemoReport> {
  const steps: string[] = [];
  const checks: DemoCheck[] = [];
  const step = (s: string) => {
    steps.push(s);
    log(`• ${s}`);
  };
  const check = (name: string, ok: boolean, detail?: string) => {
    checks.push({ name, ok, ...(detail ? { detail } : {}) });
    log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` (${detail})` : ''}`);
  };
  const pos = (s: EcsState) => JSON.stringify(s.entities.e1?.Position);

  const engine = (await Engine.create(createProject('Movement demo', 'ecs', movementDefinitions), defaultRegistry(), stores)) as EcsEngine;
  step('Defined Position, Velocity and MovementSystem');

  await engine.dispatch('main', { kind: 'createEntity', components: { Position: { x: 0, y: 0 }, Velocity: { dx: 1, dy: 2 } } });
  step('Created Player entity e1 at (0,0) with velocity (1,2)');

  const t10 = await runTicks(engine, 'main', 10);
  step(`Ran 10 ticks: e1.Position = ${pos(t10)}`);
  const snap = await engine.history.snapshot('main');
  step(`Snapshot at seq ${snap.seq} (tick ${snap.tick})`);

  const t20 = await runTicks(engine, 'main', 10);
  step(`Ran another 10 ticks: e1.Position = ${pos(t20)}`);
  check('tick 20 position is (20,40)', deepEqual(t20.entities.e1?.Position, { x: 20, y: 40 }), pos(t20));

  const restored = await engine.history.reconstruct('main', { tick: 10 });
  step(`Restored tick 10 from snapshot @seq ${restored.fromSnapshot}: e1.Position = ${pos(restored.state)}`);
  check('snapshot restore equals state recorded at tick 10', deepEqual(restored.state, t10));

  const t15 = await engine.history.reconstruct('main', { tick: 15 });
  step(`Replayed to tick 15: e1.Position = ${pos(t15.state)} (snapshot @${t15.fromSnapshot} + ${t15.seq - t15.fromSnapshot} events)`);
  const t15Scratch = await engine.history.replayFromScratch('main', { tick: 15 });
  check('snapshot+replay equals replay from scratch at tick 15', deepEqual(t15.state, t15Scratch));

  const mainLogBefore = JSON.stringify(await stores.events.read('main'));
  await engine.fork('alt', 'main', { tick: 15 }, 'velocity changed at tick 15');
  step('Created branch "alt" from main at tick 15');
  await engine.dispatch('alt', { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dx', value: -1 });
  await engine.dispatch('alt', { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dy', value: 0 });
  step('Changed e1.Velocity to (-1,0) on alt');
  const alt20 = await runTicks(engine, 'alt', 5);
  step(`Ran alt to tick 20: e1.Position = ${pos(alt20)}`);

  const main20 = await engine.state('main');
  check('branch did not mutate parent history', JSON.stringify(await stores.events.read('main')) === mainLogBefore);
  check('main still at (20,40)', deepEqual(main20.entities.e1?.Position, { x: 20, y: 40 }));
  check('alt diverged to (10,30)', deepEqual(alt20.entities.e1?.Position, { x: 10, y: 30 }), pos(alt20));
  check('alt replays identically from scratch', deepEqual(await engine.history.replayFromScratch('alt'), alt20));

  const diff = diffJson(main20, alt20);
  step(`Compared main@20 vs alt@20: ${diff.length} differences`);
  for (const d of diff) log(`    ${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`);

  return { steps, checks, diff, ok: checks.every((c) => c.ok) };
}
