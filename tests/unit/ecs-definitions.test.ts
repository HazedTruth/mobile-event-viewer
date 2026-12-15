import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEcsDefinitions } from '../../src/models/ecs/index.js';
import type { EcsDefinitions, SystemDef } from '../../src/models/ecs/types.js';
import { movementDefinitions } from '../fixtures/movement.js';

function withSystem(sys: Partial<SystemDef>): EcsDefinitions {
  const d = structuredClone(movementDefinitions);
  d.components.Label = { fields: { text: 'string' } };
  d.systems.push({ name: 'S', order: 20, requires: ['Position'], ops: [], ...sys } as SystemDef);
  return d;
}

const messages = (d: unknown) => validateEcsDefinitions(d).map((i) => `${i.path}: ${i.message}`).join('\n');

test('the movement example is valid', () => {
  assert.deepEqual(validateEcsDefinitions(movementDefinitions), []);
});

test('invalid references are detected', () => {
  assert.match(messages(withSystem({ requires: ['Nope'] })), /unknown component "Nope"/);
  assert.match(messages(withSystem({ ops: [{ op: 'set', target: 'Position.z', value: 1 }] })), /has no field "z"/);
  assert.match(messages(withSystem({ ops: [{ op: 'set', target: 'Velocity.dx', value: 1 }] })), /does not require "Velocity"/);
  assert.match(messages(withSystem({ ops: [{ op: 'set', target: 'Position.x', value: { ref: 'Ghost.x' } }] })), /unknown component "Ghost"/);
  assert.match(messages(withSystem({ ops: [{ op: 'addComponent', component: 'Ghost' }] })), /unknown component "Ghost"/);
  assert.match(messages(withSystem({ ops: [{ op: 'explode' } as never] })), /unknown op "explode"/);
});

test('execution order must be explicit and unique', () => {
  assert.match(messages(withSystem({ order: 10 })), /order 10 already used by "MovementSystem"/);
  assert.match(messages(withSystem({ name: 'MovementSystem' })), /duplicate system name/);
});

test('arithmetic ops require numeric targets', () => {
  const d = withSystem({ requires: ['Label'], ops: [{ op: 'add', target: 'Label.text', value: 1 }] });
  assert.match(messages(d), /needs a number, integer or vector field/);
});

test('component and field definitions are checked', () => {
  assert.match(messages({ components: { 'bad name': { fields: {} } }, systems: [] }), /invalid component name/);
  assert.match(messages({ components: { A: { fields: { x: 'float' } } }, systems: [] }), /unknown type "float"/);
  assert.match(messages({ components: {}, systems: {} }), /systems: must be an array/);
});
