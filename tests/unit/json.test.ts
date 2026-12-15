import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checksum, deepEqual, diffJson, stableStringify } from '../../src/core/json.js';

test('stableStringify is independent of key order', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(checksum({ x: 1, y: 2 }), checksum({ y: 2, x: 1 }));
  assert.ok(deepEqual([1, { a: 1 }], [1, { a: 1 }]));
  assert.ok(!deepEqual([1, 2], [2, 1]));
});

test('diffJson reports added, removed and changed paths', () => {
  const d = diffJson({ a: 1, b: { c: 2 }, gone: true }, { a: 1, b: { c: 3 }, added: 'x' });
  assert.deepEqual(d, [
    { path: 'added', kind: 'added', after: 'x' },
    { path: 'b.c', kind: 'changed', before: 2, after: 3 },
    { path: 'gone', kind: 'removed', before: true },
  ]);
  assert.deepEqual(diffJson({ a: 1 }, { a: 1 }), []);
});
