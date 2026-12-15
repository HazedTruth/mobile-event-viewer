import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultValue, normalizeFieldDef, validateFieldDef, validateValue, type FieldDef } from '../../src/core/definitions/fields.js';

const ok = (def: FieldDef, v: unknown) => assert.deepEqual(validateValue(def, v, 'f'), [], `${JSON.stringify(v)} should be a valid ${def.type}`);
const bad = (def: FieldDef, v: unknown) => assert.equal(validateValue(def, v, 'f').length > 0, true, `${JSON.stringify(v)} should be rejected as ${def.type}`);

test('scalar types', () => {
  ok({ type: 'number' }, 1.5);
  bad({ type: 'number' }, Number.NaN);
  bad({ type: 'number' }, Infinity);
  bad({ type: 'number' }, '1');
  ok({ type: 'integer' }, 3);
  bad({ type: 'integer' }, 3.5);
  ok({ type: 'boolean' }, false);
  bad({ type: 'boolean' }, 0);
  ok({ type: 'string' }, '');
  bad({ type: 'string' }, null);
});

test('vector, array and object types', () => {
  ok({ type: 'vector', size: 2 }, [1, 2]);
  bad({ type: 'vector', size: 2 }, [1, 2, 3]);
  bad({ type: 'vector', size: 3 }, [1, 'a', 3]);
  ok({ type: 'array', items: { type: 'integer' } }, [1, 2]);
  bad({ type: 'array', items: { type: 'integer' } }, [1, 2.5]);
  const obj: FieldDef = { type: 'object', fields: { hp: { type: 'integer' }, name: { type: 'string' } } };
  ok(obj, { hp: 1, name: 'a' });
  ok(obj, { hp: 1 }); // omitted fields take defaults
  bad(obj, { hp: 1, extra: true });
  bad(obj, { hp: 'x' });
});

test('field definitions are validated, including defaults', () => {
  assert.deepEqual(validateFieldDef(normalizeFieldDef('number'), 'x'), []);
  assert.deepEqual(validateFieldDef(normalizeFieldDef('vector3'), 'v'), []);
  assert.match(validateFieldDef({ type: 'float' }, 'x')[0]!.message, /unknown type "float"/);
  assert.match(validateFieldDef({ type: 'integer', default: 1.5 }, 'x')[0]!.path, /x\.default/);
  assert.match(validateFieldDef({ type: 'vector', size: 4 }, 'v')[0]!.message, /size/);
});

test('defaults', () => {
  assert.equal(defaultValue({ type: 'number' }), 0);
  assert.deepEqual(defaultValue({ type: 'vector', size: 3 }), [0, 0, 0]);
  assert.equal(defaultValue({ type: 'string', default: 'hi' }), 'hi');
  assert.deepEqual(defaultValue({ type: 'object', fields: { a: { type: 'boolean' } } }), { a: false });
});
