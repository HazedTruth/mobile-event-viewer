import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDemo } from '../../src/app/demo.js';
import { memoryStores } from '../../src/persistence/memory/index.js';

test('Plan.md §10 proof of concept passes all its checks', async () => {
  const report = await runDemo(memoryStores());
  for (const c of report.checks) assert.ok(c.ok, `${c.name} ${c.detail ?? ''}`);
  assert.deepEqual(report.diff.map((d) => d.path), ['entities.e1.Position.x', 'entities.e1.Position.y', 'entities.e1.Velocity.dx', 'entities.e1.Velocity.dy']);
});
