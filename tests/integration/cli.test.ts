import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cliPath = join(root, 'dist/src/app/cli.js');

function cli(dir: string, ...args: string[]): string {
  return execFileSync(process.execPath, [cliPath, ...args, '--project', dir], { encoding: 'utf8' });
}
function cliJson(dir: string, ...args: string[]): any {
  return JSON.parse(cli(dir, ...args, '--json'));
}
function cliFails(dir: string, ...args: string[]): string {
  try {
    cli(dir, ...args);
  } catch (err) {
    return String((err as { stderr: string }).stderr);
  }
  throw new Error(`expected failure: ${args.join(' ')}`);
}

test('Plan.md §2.7 definition of done, through the CLI', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'mev-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'proj');

  cli(dir, 'init', 'Movement');
  cli(dir, 'component', 'add', 'Position', '--fields', '{"x":"number","y":"number"}');
  cli(dir, 'component', 'add', 'Velocity', '--fields', '{"dx":"number","dy":"number"}');
  assert.match(cli(dir, 'entity', 'add', '--with', 'Position={"x":0,"y":0}', '--with', 'Velocity={"dx":1,"dy":2}'), /Created e1/);
  cli(dir, 'system', 'add', join(root, 'examples/movement-system.json'));
  assert.match(cli(dir, 'run', '--ticks', '10'), /tick 0 → 10/);

  assert.deepEqual(cliJson(dir, 'state').entities.e1.Position, { x: 10, y: 20 });
  assert.equal(cliJson(dir, 'history', '--type', 'TickCompleted').length, 10);
  assert.deepEqual(cliJson(dir, 'state', '--tick', '0').entities.e1.Position, { x: 0, y: 0 }, 'initial state restorable');
  assert.deepEqual(cliJson(dir, 'state', '--tick', '4').entities.e1.Position, { x: 4, y: 8 }, 'arbitrary historical point');

  cli(dir, 'branch', 'create', 'alt', '--tick', '5');
  cli(dir, 'set', 'e1', 'Velocity.dx', '0', '--branch', 'alt');
  cli(dir, 'run', '--ticks', '5', '--branch', 'alt');
  assert.deepEqual(cliJson(dir, 'state', '--branch', 'alt').entities.e1.Position, { x: 5, y: 20 });
  assert.deepEqual(cliJson(dir, 'state').entities.e1.Position, { x: 10, y: 20 }, 'main untouched');
  const diff = cliJson(dir, 'diff', 'main', 'alt');
  assert.deepEqual(diff.map((d: { path: string }) => d.path), ['entities.e1.Position.x', 'entities.e1.Velocity.dx']);

  assert.match(cli(dir, 'verify'), /All branches verified/);

  const bundle = join(base, 'bundle.json');
  cli(dir, 'export', bundle);
  const copy = join(base, 'copy');
  cli(dir, 'import', bundle, copy);
  assert.deepEqual(cliJson(copy, 'state', '--branch', 'alt'), cliJson(dir, 'state', '--branch', 'alt'));
  assert.equal(cliJson(copy, 'info').project.id, cliJson(dir, 'info').project.id);

  // Actionable errors
  assert.match(cliFails(dir, 'set', 'e1', 'Position.x', '"far"'), /Position\.x: expected a finite number/);
  assert.match(cliFails(dir, 'component', 'set', 'Position', '--fields', '{"x":"number"}'), /MovementSystem.*has no field "y"/);
  assert.match(cliFails(dir, 'state', '--tick', '99'), /Tick 99 has not been reached/);
});
