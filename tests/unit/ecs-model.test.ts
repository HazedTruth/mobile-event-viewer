import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionError, ValidationError } from '../../src/core/errors.js';
import { deepClone } from '../../src/core/json.js';
import { ecsModel } from '../../src/models/ecs/model.js';
import type { EcsDefinitions } from '../../src/models/ecs/types.js';
import { movementDefinitions, newEngine, playerEngine, runTicks } from '../fixtures/movement.js';

test('step does not mutate its input and its state equals replaying its events', () => {
  const defs = movementDefinitions;
  let s = ecsModel.initialState(defs);
  s = ecsModel.step(defs, s, { kind: 'createEntity', components: { Position: {}, Velocity: { dx: 3 } } }).state;
  const before = deepClone(s);
  const r = ecsModel.step(defs, s, { kind: 'tick' });
  assert.deepEqual(s, before);
  const replayed = deepClone(before);
  for (const e of r.events) ecsModel.apply(replayed, e);
  assert.deepEqual(replayed, r.state);
  assert.deepEqual(r.state.entities.e1?.Position, { x: 3, y: 0 });
  assert.equal(r.state.tick, 1);
  assert.equal(r.events.at(-1)?.type, 'TickCompleted');
  assert.ok(r.events.every((e) => e.tick === 1), 'all events of a tick carry the new tick');
});

test('systems only touch entities with all required components', async () => {
  const e = await playerEngine();
  await e.dispatch('main', { kind: 'createEntity', components: { Position: { x: 5, y: 5 } } });
  const s = await runTicks(e, 'main', 3);
  assert.deepEqual(s.entities.e1?.Position, { x: 3, y: 6 });
  assert.deepEqual(s.entities.e2?.Position, { x: 5, y: 5 });
});

test('a failing system rolls back the whole tick', async () => {
  const defs: EcsDefinitions = {
    components: { Counter: { fields: { n: 'integer', step: 'number' } } },
    systems: [{ name: 'Count', order: 1, requires: ['Counter'], ops: [{ op: 'add', target: 'Counter.n', value: { ref: 'Counter.step' } }] }],
  };
  const e = await newEngine({ defs });
  await e.dispatch('main', { kind: 'createEntity', components: { Counter: { n: 0, step: 1 } } });
  await e.dispatch('main', { kind: 'createEntity', components: { Counter: { n: 0, step: 1 } } });
  await runTicks(e, 'main', 2);
  await e.dispatch('main', { kind: 'setField', entity: 'e2', component: 'Counter', field: 'step', value: 0.5 });
  const seqBefore = await e.history.headSeq('main');
  const stateBefore = deepClone(await e.state('main'));

  await assert.rejects(e.dispatch('main', { kind: 'tick' }), (err: unknown) => {
    assert.ok(err instanceof ExecutionError);
    assert.match(err.message, /Count.*e2.*Counter\.n.*integer/);
    return true;
  });
  assert.equal(await e.history.headSeq('main'), seqBefore, 'no events committed');
  assert.deepEqual(await e.state('main'), stateBefore, 'e1 change from the same tick was rolled back too');
  assert.deepEqual(await e.history.replayFromScratch('main'), stateBefore);
});

test('invalid input is rejected without events', async () => {
  const e = await playerEngine();
  const seq = await e.history.headSeq('main');
  await assert.rejects(e.dispatch('main', { kind: 'setField', entity: 'e1', component: 'Position', field: 'x', value: 'far' }), ValidationError);
  await assert.rejects(e.dispatch('main', { kind: 'setField', entity: 'e9', component: 'Position', field: 'x', value: 1 }), /unknown entity "e9"/);
  await assert.rejects(e.dispatch('main', { kind: 'createEntity', components: { Ghost: {} } }), /unknown component "Ghost"/);
  await assert.rejects(e.dispatch('main', { kind: 'addComponent', entity: 'e1', component: 'Position' }), /already has Position/);
  assert.equal(await e.history.headSeq('main'), seq);
});

test('conditions, entity creation/deletion and component add/remove inside systems', async () => {
  const defs: EcsDefinitions = {
    components: {
      Life: { fields: { ttl: 'integer' } },
      Spawner: { fields: { every: 'integer' } },
      Dead: { fields: {} },
    },
    systems: [
      {
        name: 'Spawn',
        order: 1,
        requires: ['Spawner'],
        ops: [{ op: 'if', cond: { cmp: '==', a: { ref: '$tick' }, b: 2 }, then: [{ op: 'createEntity', components: { Life: { ttl: 2 } } }] }],
      },
      {
        name: 'Age',
        order: 2,
        requires: ['Life'],
        ops: [
          { op: 'sub', target: 'Life.ttl', value: 1 },
          { op: 'if', cond: { cmp: '<=', a: { ref: 'Life.ttl' }, b: 0 }, then: [{ op: 'addComponent', component: 'Dead' }] },
        ],
      },
      { name: 'Reap', order: 3, requires: ['Dead'], ops: [{ op: 'deleteEntity' }] },
    ],
  };
  const e = await newEngine({ defs });
  await e.dispatch('main', { kind: 'createEntity', components: { Spawner: { every: 1 } } });
  const t2 = await runTicks(e, 'main', 2);
  assert.deepEqual(t2.entities.e2, { Life: { ttl: 1 } }, 'spawned at tick 2 and aged once in the same tick');
  const t3 = await runTicks(e, 'main', 1);
  assert.equal(t3.entities.e2, undefined, 'reaped when ttl reached 0');
  assert.equal(t3.nextEntity, 3, 'entity ids are never reused');
  assert.deepEqual(await e.history.replayFromScratch('main'), t3);
});

test('entities are processed in numeric id order (e2 before e10)', async () => {
  const defs: EcsDefinitions = {
    components: { Tag: { fields: { order: 'integer' } }, Clock: { fields: { n: 'integer' } } },
    systems: [{ name: 'Stamp', order: 1, requires: ['Tag'], ops: [{ op: 'createEntity', components: { Clock: { n: { ref: 'Tag.order' } } } }] }],
  };
  const e = await newEngine({ defs });
  for (let i = 1; i <= 10; i++) await e.dispatch('main', { kind: 'createEntity', components: { Tag: { order: i } } });
  const s = await runTicks(e, 'main', 1);
  const clocks = Object.keys(s.entities).filter((id) => s.entities[id]!.Clock).map((id) => s.entities[id]!.Clock!.n);
  assert.deepEqual(clocks, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('vector arithmetic', async () => {
  const defs: EcsDefinitions = {
    components: { Body: { fields: { p: 'vector2', v: 'vector2' } } },
    systems: [{ name: 'Move', order: 1, requires: ['Body'], ops: [{ op: 'add', target: 'Body.p', value: { ref: 'Body.v' } }] }],
  };
  const e = await newEngine({ defs });
  await e.dispatch('main', { kind: 'createEntity', components: { Body: { v: [0.5, -1] } } });
  const s = await runTicks(e, 'main', 4);
  assert.deepEqual(s.entities.e1?.Body?.p, [2, -4]);
});
