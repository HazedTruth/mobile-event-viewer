import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConflictError, NotFoundError } from '../../src/core/errors.js';
import { deepClone } from '../../src/core/json.js';
import type { EcsState } from '../../src/models/ecs/types.js';
import { memoryStores } from '../../src/persistence/memory/index.js';
import { playerEngine, runTicks } from '../fixtures/movement.js';

test('identical inputs and definitions produce identical results', async () => {
  const run = async () => {
    const stores = memoryStores();
    const e = await playerEngine({ stores });
    await e.dispatch('main', { kind: 'createEntity', components: { Position: { x: 1.1, y: -3 }, Velocity: { dx: 0.1, dy: 0.7 } } });
    await runTicks(e, 'main', 50);
    return { state: await e.state('main'), events: (await stores.events.read('main')).map(({ branchId: _b, ...r }) => r) };
  };
  const [a, b] = [await run(), await run()];
  assert.deepEqual(a.state, b.state);
  assert.deepEqual(a.events, b.events);
});

test('event replay matches uninterrupted execution at every tick (with and without snapshots)', async () => {
  for (const snapshotEvery of [0, 3, 10]) {
    const e = await playerEngine({ snapshotEvery });
    const live: EcsState[] = [deepClone(await e.state('main'))];
    for (let t = 1; t <= 20; t++) live.push(deepClone((await e.dispatch('main', { kind: 'tick' })).state));
    for (let t = 0; t <= 20; t++) {
      const viaHistory = await e.history.reconstruct('main', { tick: t });
      assert.deepEqual(viaHistory.state, live[t], `snapshotEvery=${snapshotEvery} tick=${t}`);
      assert.deepEqual(await e.history.replayFromScratch('main', { tick: t }), live[t]);
    }
    const snaps = await e.history.snapshots('main');
    assert.equal(snaps.length, snapshotEvery === 0 ? 0 : Math.floor(20 / snapshotEvery));
  }
});

test('snapshot restoration produces the expected state and is used for reconstruction', async () => {
  const e = await playerEngine({ snapshotEvery: 0 });
  await runTicks(e, 'main', 10);
  const snap = await e.history.snapshot('main');
  assert.equal(snap.tick, 10);
  await runTicks(e, 'main', 10);
  const r = await e.history.reconstruct('main', { tick: 15 });
  assert.equal(r.fromSnapshot, snap.seq, 'started from the tick-10 snapshot');
  assert.deepEqual(r.state.entities.e1?.Position, { x: 15, y: 30 });
  const at10 = await e.history.reconstruct('main', { tick: 10 });
  assert.deepEqual(at10.state, snap.state);
  const initial = await e.history.reconstruct('main', { tick: 0 });
  assert.deepEqual(initial.state.entities.e1?.Position, { x: 0, y: 0 }, 'tick 0 includes setup edits');
});

test('branches do not mutate their parent and can diverge', async () => {
  const stores = memoryStores();
  const e = await playerEngine({ stores });
  await runTicks(e, 'main', 20);
  const mainEvents = JSON.stringify(await stores.events.read('main'));
  const main20 = deepClone(await e.state('main'));

  const fork = await e.fork('alt', 'main', { tick: 15 });
  assert.deepEqual((await e.state('alt')).entities.e1?.Position, { x: 15, y: 30 });
  await e.dispatch('alt', { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dx', value: -1 });
  const alt20 = await runTicks(e, 'alt', 5);

  assert.deepEqual(alt20.entities.e1?.Position, { x: 10, y: 40 });
  assert.equal(JSON.stringify(await stores.events.read('main')), mainEvents);
  assert.deepEqual(await e.state('main'), main20);
  assert.deepEqual(await e.history.reconstruct('alt', { seq: fork.parentSeq }), await e.history.reconstruct('main', { tick: 15 }), 'shared history is identical');
  assert.equal((await e.state('alt', { tick: 15 })).entities.e1?.Velocity?.dx, -1, 'edits made at tick 15 belong to tick 15');

  // Branch of a branch, forked before the velocity change, inherits both ancestors correctly.
  await e.fork('alt2', 'alt', { tick: 17 });
  assert.deepEqual((await e.state('alt2')).entities.e1?.Position, { x: 13, y: 34 });
  const alt2 = await runTicks(e, 'alt2', 3);
  assert.deepEqual(alt2, alt20, 'same inputs on a sibling lineage give the same result');
});

test('history positions are validated', async () => {
  const e = await playerEngine();
  await runTicks(e, 'main', 3);
  await assert.rejects(e.history.reconstruct('main', { tick: 4 }), NotFoundError);
  await assert.rejects(e.history.reconstruct('main', { seq: 9999 }), NotFoundError);
  await assert.rejects(e.history.reconstruct('nope'), /Unknown branch "nope"/);
  await assert.rejects(e.fork('main', 'main'), ConflictError);
  await assert.rejects(e.fork('bad name', 'main'), /Invalid branch name/);
});

test('appends against a stale head are rejected', async () => {
  const e = await playerEngine();
  const head = await e.history.headSeq('main');
  await e.dispatch('main', { kind: 'tick' });
  await assert.rejects(e.history.append('main', head, [{ type: 'TickCompleted', category: 'execution', tick: 1, payload: { tick: 1 } }]), ConflictError);
});

test('historical records are not modified in place', async () => {
  const stores = memoryStores();
  const e = await playerEngine({ stores });
  await runTicks(e, 'main', 5);
  const first = JSON.stringify((await stores.events.read('main')).slice(0, 10));
  await runTicks(e, 'main', 5);
  await e.history.snapshot('main', { tick: 3 });
  assert.equal(JSON.stringify((await stores.events.read('main')).slice(0, 10)), first);
});
