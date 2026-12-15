import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionError } from '../../src/core/errors.js';
import { deepClone } from '../../src/core/json.js';
import { exportBundle, importBundle } from '../../src/core/project/bundle.js';
import { runEcsTicks } from '../../src/models/ecs/run.js';
import type { EcsDefinitions, EcsInput, EcsState } from '../../src/models/ecs/types.js';
import { defaultRegistry } from '../../src/models/index.js';
import { memoryStores } from '../../src/persistence/memory/index.js';
import { newEngine, playerEngine, runTicks } from '../fixtures/movement.js';

test('copy-on-write: earlier states are never changed by later steps', async () => {
  const e = await playerEngine();
  await e.dispatch('main', { kind: 'createEntity', components: { Position: { x: 9, y: 9 } } }); // never touched by systems
  const held: Array<[EcsState, EcsState]> = [];
  for (let i = 0; i < 5; i++) {
    const s = (await e.dispatch('main', { kind: 'tick' })).state;
    held.push([s, deepClone(s)]);
  }
  await e.fork('alt', 'main', { tick: 2 });
  await e.dispatch('alt', { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dx', value: 5 });
  await e.dispatch('alt', { kind: 'removeComponent', entity: 'e2', component: 'Position' });
  await runTicks(e, 'alt', 3);
  await runTicks(e, 'main', 3);
  for (const [live, copy] of held) assert.deepEqual(live, copy);
  const s = await e.state('main');
  assert.equal(s.entities.e2, held[0]![0].entities.e2, 'untouched entities are shared, not copied');
});

test('atomic batches commit all inputs or none', async () => {
  const e = await playerEngine();
  const seq = await e.history.headSeq('main');
  const inputs: EcsInput[] = [{ kind: 'tick' }, { kind: 'setField', entity: 'e1', component: 'Position', field: 'x', value: 'bad' }, { kind: 'tick' }];
  await assert.rejects(e.dispatchBatch('main', inputs), /expected a finite number/);
  assert.equal(await e.history.headSeq('main'), seq);

  const r = await e.dispatchBatch('main', inputs, { atomic: false });
  assert.equal(r.applied, 1);
  assert.equal(r.failed?.index, 1);
  assert.equal(r.state.tick, 1);
  assert.equal(await e.history.headSeq('main'), seq + 3);
  assert.deepEqual(await e.history.replayFromScratch('main'), r.state);
});

test('a batch spanning several snapshot boundaries snapshots each at the right state', async () => {
  const e = await playerEngine({ snapshotEvery: 3 });
  await e.dispatchBatch('main', Array.from({ length: 10 }, () => ({ kind: 'tick' }) as const));
  const snaps = await e.history.snapshots('main');
  assert.deepEqual(snaps.map((s) => s.tick), [3, 6, 9]);
  for (const s of snaps) {
    const viaSnapshot = await e.history.reconstruct('main', { seq: s.seq });
    assert.equal(viaSnapshot.fromSnapshot, s.seq);
    assert.deepEqual(viaSnapshot.state, await e.history.replayFromScratch('main', { seq: s.seq }));
  }
});

test('runEcsTicks keeps ticks before a failing one', async () => {
  const defs: EcsDefinitions = {
    components: { C: { fields: { n: 'integer' } } },
    systems: [
      { name: 'Inc', order: 1, requires: ['C'], ops: [{ op: 'add', target: 'C.n', value: 1 }] },
      { name: 'Boom', order: 2, requires: ['C'], ops: [{ op: 'if', cond: { cmp: '==', a: { ref: 'C.n' }, b: 7 }, then: [{ op: 'set', target: 'C.n', value: 0.5 }] }] },
    ],
  };
  const e = await newEngine({ defs });
  await e.dispatch('main', { kind: 'createEntity', components: { C: {} } });
  const r = await runEcsTicks(e, 'main', 20, { chunk: 4 });
  assert.ok(r.error instanceof ExecutionError);
  assert.equal(r.ticksRun, 6);
  assert.equal((await e.state('main')).tick, 6);
  assert.equal((await e.state('main')).entities.e1?.C?.n, 6);
});

test('head cache is bounded', async () => {
  const e = await playerEngine();
  await runTicks(e, 'main', 2);
  for (let i = 0; i < 10; i++) {
    await e.fork(`b${i}`, 'main');
    await runTicks(e, `b${i}`, 1);
  }
  assert.ok((e as unknown as { heads: Map<string, unknown> }).heads.size <= 4);
  assert.equal((await e.state('b0')).tick, 3, 'evicted heads are rebuilt on demand');
});

test('tick index agrees with a linear scan on random branching histories', async () => {
  let seed = 42;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  for (let round = 0; round < 5; round++) {
    const e = await playerEngine();
    const branches = ['main'];
    for (let step = 0; step < 60; step++) {
      const b = branches[rand(branches.length)]!;
      const action = rand(10);
      if (action < 5) await runTicks(e, b, 1 + rand(3));
      else if (action < 8) await e.dispatch(b, { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dx', value: rand(5) });
      else {
        const head = await e.history.headSeq(b);
        const name = `r${round}s${step}`;
        await e.fork(name, b, { seq: 3 + rand(head - 2) }); // after e1 is created (seqs 1-3)
        branches.push(name);
      }
    }
    for (const b of branches) {
      const events = await e.history.events(b);
      const maxTick = Math.max(0, ...events.map((x) => x.tick));
      for (let t = 0; t <= maxTick + 1; t++) {
        const expected = t > maxTick ? undefined : events.filter((x) => x.tick <= t).at(-1)?.seq ?? 0;
        if (expected === undefined) await assert.rejects(e.history.resolveSeq(b, { tick: t }), /has not been reached/);
        else assert.equal(await e.history.resolveSeq(b, { tick: t }), expected, `round ${round} branch ${b} tick ${t}`);
      }
    }
  }
});

test('definition revisions are recorded and history validates against its own revision', async () => {
  const stores = memoryStores();
  const e = await playerEngine({ stores });
  const defs = structuredClone(e.project.definitions);
  defs.components.Label = { fields: { text: 'string' } };
  await e.updateDefinitions(defs);
  assert.equal(e.revision, 2);
  await e.dispatch('main', { kind: 'createEntity', components: { Label: { text: 'temporary' } } });
  await e.dispatch('main', { kind: 'deleteEntity', entity: 'e2' });
  const without = structuredClone(e.project.definitions);
  delete without.components.Label;
  await e.updateDefinitions(without); // allowed: no instances left
  assert.equal(e.revision, 3);
  await runTicks(e, 'main', 1);

  const events = await stores.events.read('main');
  assert.deepEqual([...new Set(events.map((x) => x.rev))], [1, 2, 3]);
  assert.deepEqual(await stores.project.listRevisions(), [1, 2, 3]);

  const bundle = await exportBundle(stores);
  const imported = await importBundle(structuredClone(bundle), defaultRegistry(), memoryStores());
  assert.deepEqual(await imported.state('main'), await e.state('main'), 'old events validated against revision 2, not current');

  const stripped = structuredClone(bundle);
  delete stripped.revisions;
  await assert.rejects(importBundle(stripped, defaultRegistry(), memoryStores()), /revision 1 is not in the bundle/);
  const tampered = structuredClone(bundle);
  (tampered.revisions!['3'] as EcsDefinitions).components.Extra = { fields: {} };
  await assert.rejects(importBundle(tampered, defaultRegistry(), memoryStores()), /differs from the project definitions/);
});
