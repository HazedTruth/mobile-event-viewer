import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportBundle, importBundle } from '../../src/core/project/bundle.js';
import { ValidationError } from '../../src/core/errors.js';
import { defaultRegistry } from '../../src/models/index.js';
import { memoryStores } from '../../src/persistence/memory/index.js';
import { playerEngine, runTicks } from '../fixtures/movement.js';

async function sample() {
  const stores = memoryStores();
  const e = await playerEngine({ stores });
  await runTicks(e, 'main', 12);
  await e.fork('alt', 'main', { tick: 4 });
  await e.dispatch('alt', { kind: 'setField', entity: 'e1', component: 'Velocity', field: 'dy', value: 0 });
  await runTicks(e, 'alt', 3);
  return { e, stores, bundle: await exportBundle(stores) };
}

test('export and import produce an equivalent project', async () => {
  const { e, bundle } = await sample();
  const roundTripped = JSON.parse(JSON.stringify(bundle));
  const target = memoryStores();
  const imported = await importBundle(roundTripped, defaultRegistry(), target);
  assert.deepEqual(imported.project, e.project, 'definitions, id and config preserved');
  for (const b of ['main', 'alt']) assert.deepEqual(await imported.state(b), await e.state(b));
  assert.deepEqual(await exportBundle(target), bundle, 're-export is identical');
});

test('duplicating assigns a new stable id', async () => {
  const { e, bundle } = await sample();
  const copy = await importBundle(bundle, defaultRegistry(), memoryStores(), { newId: true, name: 'Copy' });
  assert.notEqual(copy.project.id, e.project.id);
  assert.equal(copy.project.name, 'Copy');
  assert.deepEqual(copy.project.definitions, e.project.definitions);
});

test('invalid bundles produce actionable errors and write nothing', async () => {
  const { bundle } = await sample();
  const cases: Array<[string, (b: any) => void, RegExp]> = [
    ['wrong format', (b) => (b.format = 'zip'), /format/],
    ['bad definitions', (b) => (b.project.definitions.systems[0].requires = ['Ghost']), /unknown component "Ghost"/],
    ['sequence gap', (b) => b.events.main.splice(5, 1), /Expected seq|Sequence gap|Non-contiguous/],
    ['invalid recorded value', (b) => (b.events.main.find((x: any) => x.type === 'FieldSet').payload.value = 'oops'), /expected a finite number/],
    ['missing parent', (b) => (b.branches.find((x: any) => x.id === 'alt').parentId = 'ghost'), /missing parent "ghost"/],
    ['unsupported version', (b) => (b.project.formatVersion = 99), /unsupported format version 99/],
  ];
  for (const [name, mutate, expected] of cases) {
    const broken = structuredClone(bundle);
    mutate(broken);
    const target = memoryStores();
    await assert.rejects(importBundle(broken, defaultRegistry(), target), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, expected, name);
      return true;
    });
    assert.deepEqual(await target.branches.list(), [], `${name}: nothing written`);
  }
  await assert.rejects(importBundle('nope', defaultRegistry(), memoryStores()), ValidationError);
});
