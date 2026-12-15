import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../../src/core/execution/engine.js';
import { CorruptHistoryError } from '../../src/core/errors.js';
import { defaultRegistry } from '../../src/models/index.js';
import { fsStores } from '../../src/persistence/fs/index.js';
import type { EcsEngine } from '../../src/app/demo.js';
import { playerEngine, runTicks } from '../fixtures/movement.js';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sde-test-'));
  t.after(() => {
    try {
      chmodSync(join(dir, 'events'), 0o755);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const reopen = async (dir: string) => (await Engine.open(defaultRegistry(), fsStores(dir))) as EcsEngine;

test('project data survives reopening', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 12);
  await e.fork('alt', 'main', { tick: 5 });
  await runTicks(e, 'alt', 2);
  const e2 = await reopen(dir);
  assert.equal(e2.project.id, e.project.id);
  assert.deepEqual(await e2.state('main'), await e.state('main'));
  assert.deepEqual(await e2.state('alt'), await e.state('alt'));
  assert.deepEqual(readdirSync(join(dir, 'snapshots', 'main')), ['33.json'], 'auto snapshot at tick 10 (3 setup events + 10 ticks × 3 events)');
});

test('a branch never writes to its parent log', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 5);
  const before = readFileSync(join(dir, 'events', 'main.jsonl'));
  await e.fork('alt', 'main', { tick: 2 });
  await runTicks(e, 'alt', 10);
  assert.ok(readFileSync(join(dir, 'events', 'main.jsonl')).equals(before));
});

test('a truncated (partially written) line is reported, not skipped', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 3);
  appendFileSync(join(dir, 'events', 'main.jsonl'), '{"seq":99,"bran');
  await assert.rejects(reopen(dir).then((x) => x.state('main')), CorruptHistoryError);
});

test('an incomplete batch (missing commit marker) is reported', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 3);
  const file = join(dir, 'events', 'main.jsonl');
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  writeFileSync(file, lines.slice(0, -1).join('\n') + '\n'); // drop the TickCompleted (commit) line of the last tick
  await assert.rejects(reopen(dir).then((x) => x.state('main')), /incomplete batch/);
});

test('a corrupted snapshot is detected by checksum', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 10);
  const file = join(dir, 'snapshots', 'main', readdirSync(join(dir, 'snapshots', 'main'))[0]!);
  const [header, body] = readFileSync(file, 'utf8').split('\n');
  const state = JSON.parse(body!);
  state.entities.e1.Position.x = 999;
  writeFileSync(file, `${header}\n${JSON.stringify(state)}\n`);
  await assert.rejects(reopen(dir).then((x) => x.state('main')), /checksum mismatch/);
});

test('a failed write leaves canonical history intact', { skip: process.getuid?.() === 0 ? 'running as root: permissions are not enforced' : false }, async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 3);
  const file = join(dir, 'events', 'main.jsonl');
  const before = readFileSync(file);
  const state = structuredClone(await e.state('main'));
  chmodSync(file, 0o444);
  await assert.rejects(e.dispatch('main', { kind: 'tick' }), /EACCES|permission/i);
  chmodSync(file, 0o644);
  assert.deepEqual(await e.state('main'), state, 'in-memory head not advanced');
  assert.ok(readFileSync(file).equals(before), 'log unchanged');
  const s = await runTicks(e, 'main', 1);
  assert.equal(s.tick, 4, 'engine continues correctly after the failure');
  assert.deepEqual(await (await reopen(dir)).state('main'), s);
});
