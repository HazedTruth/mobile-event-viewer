import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ValidationError } from '../../src/core/errors.js';
import { playerEngine, runTicks } from '../fixtures/movement.js';

test('schema changes are validated against existing instances on every branch', async () => {
  const e = await playerEngine();
  await runTicks(e, 'main', 2);
  await e.fork('alt', 'main');
  const defs = () => structuredClone(e.project.definitions);

  // Removing a field still present on entities needs a migration.
  const removeField = defs();
  removeField.components.Position = { fields: { x: 'number' } };
  removeField.systems[0]!.ops = [{ op: 'add', target: 'Position.x', value: { ref: 'Velocity.dx' } }];
  await assert.rejects(e.updateDefinitions(removeField), (err: unknown) => {
    assert.ok(err instanceof ValidationError);
    assert.match(err.message, /branch main\.entities\.e1\.Position\.y.*requires a migration/);
    assert.match(err.message, /branch alt\./);
    return true;
  });

  // Changing a type incompatibly is rejected (positions are 2, 4 — not booleans).
  const retype = defs();
  retype.components.Position!.fields.x = 'boolean';
  retype.systems = [];
  await assert.rejects(e.updateDefinitions(retype), /Position\.x: expected a boolean/);

  // Removing a component in use is rejected; a system referencing it would also be invalid.
  const removeComp = defs();
  delete removeComp.components.Velocity;
  await assert.rejects(e.updateDefinitions(removeComp), ValidationError);

  assert.deepEqual(e.project.definitions, defs(), 'definitions unchanged after rejected updates');
});

test('compatible schema changes apply; new fields read as defaults', async () => {
  const e = await playerEngine();
  await runTicks(e, 'main', 1);
  const next = structuredClone(e.project.definitions);
  next.components.Position!.fields.z = { type: 'number', default: 100 };
  next.components.Health = { fields: { hp: 'integer' } };
  next.systems[0]!.ops.push({ op: 'add', target: 'Position.z', value: 1 });
  await e.updateDefinitions(next);
  const s = await runTicks(e, 'main', 1);
  assert.deepEqual(s.entities.e1?.Position, { x: 2, y: 4, z: 101 });
  assert.deepEqual(await e.history.replayFromScratch('main'), s, 'replay uses recorded mutations, unaffected by the definition change');
});

test('rename keeps the stable project id', async () => {
  const e = await playerEngine();
  const id = e.project.id;
  await e.rename('Renamed');
  assert.equal(e.project.name, 'Renamed');
  assert.equal(e.project.id, id);
  await assert.rejects(e.rename('  '), /non-empty/);
});
