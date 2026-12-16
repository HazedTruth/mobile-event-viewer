import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventRecord } from '../../src/core/events/types.js';
import { ConflictError, NotFoundError } from '../../src/core/errors.js';
import { createProject } from '../../src/core/project/project.js';
import { fsStores } from '../../src/persistence/fs/index.js';
import { memoryStores } from '../../src/persistence/memory/index.js';
import type { ProjectStores } from '../../src/persistence/types.js';

/** Every ProjectStores implementation (memory, fs, later SQLite) must pass this suite. */
const factories: Array<[string, () => { stores: ProjectStores; cleanup: () => void }]> = [
  ['memory', () => ({ stores: memoryStores(), cleanup: () => {} })],
  [
    'fs',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'mev-contract-'));
      return { stores: fsStores(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
    },
  ],
];

const rec = (seq: number, branchId = 'main', tick = 0): EventRecord => ({ seq, branchId, tick, type: 'T', category: 'mutation', payload: { seq } });

for (const [name, make] of factories) {
  describe(`${name} store contract`, () => {
    test('events: append, ranged reads, lastSeq, contiguity', async (t) => {
      const { stores, cleanup } = make();
      t.after(cleanup);
      assert.deepEqual(await stores.events.read('main'), []);
      assert.equal(await stores.events.lastSeq('main'), undefined);
      await stores.events.append('main', [rec(1), rec(2), rec(3)]);
      await stores.events.append('main', [rec(4), rec(5)]);
      assert.equal(await stores.events.lastSeq('main'), 5);
      assert.deepEqual((await stores.events.read('main')).map((r) => r.seq), [1, 2, 3, 4, 5]);
      assert.deepEqual((await stores.events.read('main', { afterSeq: 2, maxSeq: 4 })).map((r) => r.seq), [3, 4]);
      assert.deepEqual((await stores.events.read('main', { afterSeq: 5 })).map((r) => r.seq), []);
      assert.deepEqual((await stores.events.read('main', { maxSeq: 0 })).map((r) => r.seq), []);
      await assert.rejects(stores.events.append('main', [rec(7)]), ConflictError);
      // Branch logs start after their fork point.
      await stores.events.append('alt', [rec(3, 'alt'), rec(4, 'alt')]);
      assert.deepEqual((await stores.events.read('alt', { afterSeq: 3 })).map((r) => r.seq), [4]);
    });

    test('snapshots: save, list (metadata only), load', async (t) => {
      const { stores, cleanup } = make();
      t.after(cleanup);
      await stores.snapshots.save({ branchId: 'main', seq: 10, tick: 3, checksum: 'abc', state: { big: [1, 2, 3] } });
      await stores.snapshots.save({ branchId: 'main', seq: 2, tick: 1, checksum: 'def', state: {} });
      const list = await stores.snapshots.list('main');
      assert.deepEqual(list, [
        { branchId: 'main', seq: 2, tick: 1, checksum: 'def' },
        { branchId: 'main', seq: 10, tick: 3, checksum: 'abc' },
      ]);
      assert.deepEqual((await stores.snapshots.load('main', 10)).state, { big: [1, 2, 3] });
      await assert.rejects(stores.snapshots.load('main', 99), NotFoundError);
      assert.deepEqual(await stores.snapshots.list('other'), []);
    });

    test('branches and project revisions', async (t) => {
      const { stores, cleanup } = make();
      t.after(cleanup);
      await stores.branches.put({ id: 'main', parentId: null, parentSeq: 0 });
      await stores.branches.put({ id: 'alt', parentId: 'main', parentSeq: 4, label: 'x' });
      await stores.branches.put({ id: 'alt', parentId: 'main', parentSeq: 5 });
      assert.deepEqual(await stores.branches.get('alt'), { id: 'alt', parentId: 'main', parentSeq: 5 });
      assert.equal((await stores.branches.list()).length, 2);
      assert.equal(await stores.branches.get('nope'), undefined);

      const project = createProject('p', 'ecs', { components: {}, systems: [] });
      await stores.project.save(project);
      assert.deepEqual(await stores.project.load(), project);
      await stores.project.saveRevision(2, { b: 1 });
      await stores.project.saveRevision(1, { a: 1 });
      assert.deepEqual(await stores.project.listRevisions(), [1, 2]);
      assert.deepEqual(await stores.project.loadRevision(1), { a: 1 });
      assert.equal(await stores.project.loadRevision(3), undefined);
    });
  });
}
