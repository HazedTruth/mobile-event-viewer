import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../../src/core/execution/engine.js';
import { defaultRegistry } from '../../src/models/index.js';
import { fsStores } from '../../src/persistence/fs/index.js';
import { fsck } from '../../src/persistence/fs/fsck.js';
import type { EcsEngine } from '../../src/app/demo.js';
import { playerEngine, runTicks } from '../fixtures/movement.js';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sde-fsck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const reopen = async (dir: string) => (await Engine.open(defaultRegistry(), fsStores(dir))) as EcsEngine;

test('a clean project has no findings', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 12);
  assert.deepEqual(fsck(dir), []);
});

test('an interrupted trailing batch is reported, then repaired with a backup', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 3);
  const committed = structuredClone(await e.state('main'));
  const file = join(dir, 'events', 'main.jsonl');
  const original = readFileSync(file);
  // Simulate a crash mid-batch: one complete uncommitted record and a partial line.
  appendFileSync(file, JSON.stringify({ seq: 13, branchId: 'main', tick: 4, type: 'FieldSet', category: 'mutation', payload: {} }) + '\n{"seq":14,"br');

  await assert.rejects(reopen(dir).then((x) => x.state('main')), /fsck --repair/);
  const report = fsck(dir);
  assert.equal(report.length, 1);
  assert.ok(report[0]!.repairable);
  assert.ok(!report[0]!.repaired, 'no changes without --repair');

  const repaired = fsck(dir, { repair: true });
  assert.match(repaired[0]!.repaired!, /truncated to last committed batch \(seq 12\)/);
  assert.ok(readFileSync(file).equals(original));
  assert.ok(existsSync(`${file}.bak-1`));
  assert.deepEqual(await (await reopen(dir)).state('main'), committed);
  assert.deepEqual(fsck(dir), []);
});

test('damage in the middle of a log is never repaired automatically', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 3);
  const file = join(dir, 'events', 'main.jsonl');
  const lines = readFileSync(file, 'utf8').split('\n');
  lines[4] = '{garbage';
  writeFileSync(file, lines.join('\n'));
  const before = readFileSync(file);
  const report = fsck(dir, { repair: true });
  assert.equal(report.length, 1);
  assert.equal(report[0]!.repairable, false);
  assert.equal(report[0]!.repaired, undefined);
  assert.ok(readFileSync(file).equals(before));
});

test('corrupt snapshots are moved aside and state is rebuilt from events', async (t) => {
  const dir = tempDir(t);
  const e = await playerEngine({ stores: fsStores(dir) });
  await runTicks(e, 'main', 10);
  const expected = structuredClone(await e.state('main'));
  const snapDir = join(dir, 'snapshots', 'main');
  const file = join(snapDir, readdirSync(snapDir)[0]!);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"x":10', '"x":11'));
  assert.equal(fsck(dir)[0]!.message, 'checksum mismatch');
  fsck(dir, { repair: true });
  assert.ok(existsSync(`${file}.corrupt`));
  assert.deepEqual(await (await reopen(dir)).state('main'), expected);
});
