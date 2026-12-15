#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { normalizeFieldDef } from '../core/definitions/fields.js';
import { SdeError } from '../core/errors.js';
import { Engine } from '../core/execution/engine.js';
import type { HistoryPoint } from '../core/history/history.js';
import { deepEqual, diffJson, stableStringify } from '../core/json.js';
import { exportBundle, importBundle } from '../core/project/bundle.js';
import { createProject } from '../core/project/project.js';
import { defaultRegistry } from '../models/index.js';
import { sortedEntityIds, type ComponentValue, type EcsDefinitions, type EcsInput, type SystemDef } from '../models/ecs/types.js';
import { fsStores, isProjectDir } from '../persistence/fs/index.js';
import { fsck } from '../persistence/fs/fsck.js';
import { runEcsTicks } from '../models/ecs/run.js';
import { runDemo, runTicks, type EcsEngine } from './demo.js';

const USAGE = `sde — Stateful Development Environment (ECS proof of concept)

Usage: sde <command> [args] [--project <dir>] [--branch <name>] [--json]
The project directory defaults to $SDE_PROJECT or the current directory.

Projects
  init <name> [--snapshot-every N]     create a project in --project dir
  info                                 project, branches, components, systems
  rename <name>
  export <file.json>                   single-file bundle (definitions + history)
  import <file.json> <dir> [--new-id]  validate and import a bundle into a new dir
  duplicate <dir> [--name <n>]         copy this project under a new id

Definitions
  component add|set <Name> --fields '{"x":"number","y":"number"}'
  component remove <Name>
  system add|set <file.json | json>    structured system definition
  system remove <Name>

Entities (recorded as events on --branch, default main)
  entity add [--with Comp='{"f":1}']... [--count N]
  entity remove <id>
  entity attach <id> <Comp> ['{"f":1}']
  entity detach <id> <Comp>
  entity list [--component <Comp>] [--tick T]
  set <id> <Comp.field> <json-value>

Simulation and history
  run [--ticks N]                      run N ticks (default 1)
  state [--tick T | --seq S] [--entity id]
  history [--from S] [--limit N] [--type T]
  snapshot [--tick T | --seq S]
  snapshots
  branch create <name> [--from <branch>] [--tick T | --seq S]
  branch list
  diff <a> <b>                         points: main, main@20 (tick), main#15 (seq)
  verify                               replay-from-scratch vs snapshots on every branch
  fsck [--repair]                      file-level check; --repair truncates an incomplete trailing
                                       batch (with backup) and moves corrupt snapshots aside

  batch <file> [--partial]             apply inputs from a JSON array or JSONL file in one commit;
                                       --partial keeps the inputs before a failing one

  demo [--keep]                        run the Plan.md §10 proof of concept end to end
`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string', short: 'p' },
    branch: { type: 'string', short: 'b' },
    json: { type: 'boolean' },
    fields: { type: 'string' },
    with: { type: 'string', multiple: true },
    ticks: { type: 'string', short: 'n' },
    tick: { type: 'string' },
    seq: { type: 'string' },
    from: { type: 'string' },
    limit: { type: 'string' },
    type: { type: 'string' },
    entity: { type: 'string' },
    component: { type: 'string' },
    name: { type: 'string' },
    'new-id': { type: 'boolean' },
    'snapshot-every': { type: 'string' },
    count: { type: 'string' },
    partial: { type: 'boolean' },
    repair: { type: 'boolean' },
    keep: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const registry = defaultRegistry();
const projectDir = resolve(opts.project ?? process.env.SDE_PROJECT ?? '.');
const branch = opts.branch ?? 'main';

function out(text: unknown, json?: unknown): void {
  if (opts.json) console.log(stableStringify(json ?? text, 2));
  else console.log(typeof text === 'string' ? text : JSON.stringify(text, null, 2));
}

function fail(message: string): never {
  throw new SdeError(message);
}

function int(v: string | undefined, what: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) fail(`${what} must be a non-negative integer, got "${v}"`);
  return n;
}

function json(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    return fail(`${what} is not valid JSON: ${(err as Error).message}`);
  }
}

function point(): HistoryPoint {
  if (opts.tick !== undefined && opts.seq !== undefined) fail('use either --tick or --seq, not both');
  if (opts.tick !== undefined) return { tick: int(opts.tick, '--tick')! };
  if (opts.seq !== undefined) return { seq: int(opts.seq, '--seq')! };
  return 'head';
}

/** `main`, `main@20` (tick 20) or `main#15` (seq 15). */
function parsePoint(spec: string): { branch: string; at: HistoryPoint } {
  const m = /^([^@#]+)(?:([@#])(\d+))?$/.exec(spec);
  if (!m) fail(`invalid point "${spec}" (expected branch, branch@tick or branch#seq)`);
  const [, b, kind, n] = m;
  if (!kind) return { branch: b!, at: 'head' };
  return { branch: b!, at: kind === '@' ? { tick: Number(n) } : { seq: Number(n) } };
}

async function open(): Promise<EcsEngine> {
  if (!isProjectDir(projectDir)) fail(`no project.json in ${projectDir} (use "sde init <name> --project <dir>")`);
  return (await Engine.open(registry, fsStores(projectDir))) as EcsEngine;
}

function report(warnings: string[]) {
  for (const w of warnings) console.error(`warning: ${w}`);
}

// ---------------------------------------------------------------- commands

type Handler = (args: string[]) => Promise<void>;

const commands: Record<string, Handler> = {
  async init([name]) {
    if (!name) fail('usage: sde init <name>');
    if (isProjectDir(projectDir)) fail(`${projectDir} already contains a project`);
    if (existsSync(projectDir) && readdirSync(projectDir).length > 0) fail(`${projectDir} is not empty`);
    mkdirSync(projectDir, { recursive: true });
    const every = int(opts['snapshot-every'], '--snapshot-every');
    const project = createProject<EcsDefinitions>(name, 'ecs', { components: {}, systems: [] }, every !== undefined ? { snapshotEvery: every } : {});
    await Engine.create(project, registry, fsStores(projectDir));
    out(`Created project "${name}" (${project.id}) in ${projectDir}`, project);
  },

  async info() {
    const e = await open();
    const p = e.project;
    const branches = [];
    for (const b of await e.history.branches()) {
      const head = await e.history.headSeq(b.id);
      const s = await e.state(b.id);
      branches.push({ ...b, headSeq: head, tick: s.tick, entities: Object.keys(s.entities).length });
    }
    const lines = [
      `${p.name}  (id ${p.id}, model ${p.model}, format v${p.formatVersion}, definitions rev ${e.revision}, snapshot every ${p.config.snapshotEvery} ticks)`,
      '',
      'Branches:',
      ...branches.map((b) => `  ${b.id.padEnd(12)} seq ${String(b.headSeq).padStart(5)}  tick ${String(b.tick).padStart(5)}  ${b.entities} entities${b.parentId ? `  (from ${b.parentId}#${b.parentSeq})` : ''}${b.label ? `  — ${b.label}` : ''}`),
      '',
      'Components:',
      ...Object.entries(p.definitions.components).map(
        ([n, c]) => `  ${n} { ${Object.entries(c.fields).map(([f, d]) => `${f}: ${describeField(d)}`).join(', ')} }`,
      ),
      '',
      'Systems (execution order):',
      ...[...p.definitions.systems].sort((a, b) => a.order - b.order).map((s) => `  ${String(s.order).padStart(4)}  ${s.name}  requires [${s.requires.join(', ')}]  ${s.ops.length} ops${s.enabled === false ? '  (disabled)' : ''}`),
    ];
    out(lines.join('\n'), { project: p, branches });
  },

  async rename([name]) {
    if (!name) fail('usage: sde rename <name>');
    const e = await open();
    await e.rename(name);
    out(`Renamed to "${name}"`);
  },

  async component([sub, name]) {
    const e = await open();
    const defs = structuredClone(e.project.definitions);
    if (!name) fail('usage: sde component add|set|remove <Name>');
    if (sub === 'add' || sub === 'set') {
      if (!opts.fields) fail('--fields is required, e.g. --fields \'{"x":"number"}\'');
      if (sub === 'add' && defs.components[name]) fail(`component "${name}" already exists (use "component set" to change it)`);
      if (sub === 'set' && !defs.components[name]) fail(`component "${name}" does not exist`);
      defs.components[name] = { fields: json(opts.fields, '--fields') as Record<string, string> };
    } else if (sub === 'remove') {
      if (!defs.components[name]) fail(`component "${name}" does not exist`);
      delete defs.components[name];
    } else fail('usage: sde component add|set|remove <Name>');
    await e.updateDefinitions(defs);
    out(`Component ${name}: ${sub} ok`);
  },

  async system([sub, arg]) {
    const e = await open();
    const defs = structuredClone(e.project.definitions);
    if (sub === 'add' || sub === 'set') {
      if (!arg) fail('usage: sde system add <file.json | json>');
      const sys = json(existsSync(arg) ? readFileSync(arg, 'utf8') : arg, 'system definition') as SystemDef;
      const idx = defs.systems.findIndex((s) => s.name === sys.name);
      if (sub === 'add' && idx >= 0) fail(`system "${sys.name}" already exists (use "system set")`);
      if (sub === 'set' && idx < 0) fail(`system "${sys.name}" does not exist`);
      if (idx >= 0) defs.systems[idx] = sys;
      else defs.systems.push(sys);
      await e.updateDefinitions(defs);
      out(`System ${sys.name}: ${sub} ok`);
    } else if (sub === 'remove') {
      if (!defs.systems.some((s) => s.name === arg)) fail(`system "${arg}" does not exist`);
      defs.systems = defs.systems.filter((s) => s.name !== arg);
      await e.updateDefinitions(defs);
      out(`System ${arg} removed`);
    } else fail('usage: sde system add|set|remove ...');
  },

  async entity([sub, id, comp, value]) {
    const e = await open();
    let res;
    switch (sub) {
      case 'add': {
        const components: Record<string, ComponentValue> = {};
        for (const w of opts.with ?? []) {
          const eq = w.indexOf('=');
          const name = eq < 0 ? w : w.slice(0, eq);
          components[name] = eq < 0 ? {} : (json(w.slice(eq + 1), `--with ${name}`) as ComponentValue);
        }
        const count = int(opts.count, '--count') ?? 1;
        res = await e.dispatchBatch(branch, Array.from({ length: count }, () => ({ kind: 'createEntity' as const, components })));
        const created = res.records.filter((r) => r.type === 'EntityCreated').map((r) => (r.payload as { entity: string }).entity);
        out(`Created ${created.length > 3 ? `${created.length} entities (${created[0]}…${created.at(-1)})` : created.join(', ')} on ${branch}`, created);
        break;
      }
      case 'remove':
        res = await e.dispatch(branch, { kind: 'deleteEntity', entity: need(id, 'entity id') });
        out(`Removed ${id}`);
        break;
      case 'attach':
        res = await e.dispatch(branch, {
          kind: 'addComponent',
          entity: need(id, 'entity id'),
          component: need(comp, 'component'),
          ...(value ? { values: json(value, 'component value') as ComponentValue } : {}),
        });
        out(`Attached ${comp} to ${id}`);
        break;
      case 'detach':
        res = await e.dispatch(branch, { kind: 'removeComponent', entity: need(id, 'entity id'), component: need(comp, 'component') });
        out(`Detached ${comp} from ${id}`);
        break;
      case 'list': {
        const s = await e.state(branch, point());
        const ids = sortedEntityIds(s).filter((x) => !opts.component || s.entities[x]?.[opts.component]);
        const rows = ids.map((x) => `${x.padEnd(6)} ${Object.entries(s.entities[x]!).map(([c, v]) => `${c}${JSON.stringify(v)}`).join('  ')}`);
        out([`${ids.length} entities on ${branch} at tick ${s.tick}`, ...rows].join('\n'), Object.fromEntries(ids.map((x) => [x, s.entities[x]])));
        return;
      }
      default:
        fail('usage: sde entity add|remove|attach|detach|list ...');
    }
    report(res.warnings);
  },

  async set([id, target, value]) {
    const [component, field] = need(target, 'Comp.field').split('.');
    if (!component || !field) fail('target must be Comp.field');
    const e = await open();
    const res = await e.dispatch(branch, { kind: 'setField', entity: need(id, 'entity id'), component, field, value: json(need(value, 'value'), 'value') });
    out(`${id}.${component}.${field} = ${value} on ${branch}`);
    report(res.warnings);
  },

  async run() {
    const e = await open();
    const ticks = int(opts.ticks, '--ticks') ?? 1;
    const t0 = performance.now();
    const before = (await e.state(branch)).tick;
    const r = await runEcsTicks(e, branch, ticks);
    report(r.warnings);
    out(`Ran ${r.ticksRun} tick(s) on ${branch}: tick ${before} → ${r.state.tick} in ${(performance.now() - t0).toFixed(1)} ms`, { tick: r.state.tick, ticksRun: r.ticksRun });
    if (r.error) {
      throw new SdeError(`tick ${r.state.tick + 1} failed and was rolled back (${r.ticksRun} earlier tick(s) kept): ${(r.error as Error).message}`);
    }
  },

  async state() {
    const e = await open();
    const s = await e.state(branch, point());
    const view = opts.entity ? { [opts.entity]: s.entities[opts.entity] ?? fail(`no entity ${opts.entity} at this point`) } : s.entities;
    out({ tick: s.tick, entities: view });
  },

  async history() {
    const e = await open();
    const from = int(opts.from, '--from') ?? 0;
    const limit = int(opts.limit, '--limit') ?? 50;
    let events = await e.history.events(branch, { afterSeq: from });
    if (opts.type) events = events.filter((x) => x.type === opts.type);
    const shown = events.slice(0, limit);
    const lines = shown.map((x) => `#${String(x.seq).padStart(5)}  t${String(x.tick).padStart(4)}  ${x.branchId.padEnd(8)} ${x.type.padEnd(16)} ${summarize(x.payload)}`);
    if (events.length > shown.length) lines.push(`… ${events.length - shown.length} more (use --from / --limit)`);
    out(lines.join('\n') || '(no events)', shown);
  },

  async snapshot() {
    const e = await open();
    const s = await e.history.snapshot(branch, point());
    out(`Snapshot ${s.branchId}#${s.seq} (tick ${s.tick}, sha256 ${s.checksum.slice(0, 12)}…)`, { ...s, state: undefined });
  },

  async snapshots() {
    const e = await open();
    const list = await e.history.snapshots(branch);
    out(list.map((s) => `${s.branchId}#${s.seq}  tick ${s.tick}  ${s.checksum.slice(0, 12)}…`).join('\n') || '(no snapshots)', list);
  },

  async branch([sub, name]) {
    const e = await open();
    if (sub === 'list') return commands.info!([]);
    if (sub !== 'create' || !name) fail('usage: sde branch create <name> [--from <branch>] [--tick T | --seq S]');
    const meta = await e.fork(name, opts.from ?? 'main', point(), opts.name);
    out(`Created branch ${meta.id} from ${meta.parentId}#${meta.parentSeq}`, meta);
  },

  async diff([a, b]) {
    const e = await open();
    const pa = parsePoint(need(a, 'first point'));
    const pb = parsePoint(need(b, 'second point'));
    const [sa, sb] = [await e.state(pa.branch, pa.at), await e.state(pb.branch, pb.at)];
    const d = diffJson(sa, sb);
    const lines = d.map((x) => `${x.kind === 'changed' ? '~' : x.kind === 'added' ? '+' : '-'} ${x.path}: ${JSON.stringify(x.before)} → ${JSON.stringify(x.after)}`);
    out([`${a} (tick ${sa.tick}) vs ${b} (tick ${sb.tick}): ${d.length} difference(s)`, ...lines].join('\n'), d);
  },

  async batch([file]) {
    if (!file) fail('usage: sde batch <inputs.json | inputs.jsonl> [--partial]');
    const text = readFileSync(file, 'utf8').trim();
    const inputs = (text.startsWith('[') ? json(text, file) : text.split('\n').filter(Boolean).map((l, i) => json(l, `${file}:${i + 1}`))) as EcsInput[];
    if (!Array.isArray(inputs)) fail('batch file must be a JSON array or JSONL of inputs');
    const e = await open();
    const r = await e.dispatchBatch(branch, inputs, { atomic: !opts.partial });
    report(r.warnings);
    out(`Applied ${r.applied}/${inputs.length} input(s) on ${branch} (${r.records.length} events, seq ${r.seq})`, { applied: r.applied, seq: r.seq });
    if (r.failed) throw new SdeError(`input #${r.failed.index + 1} failed (earlier inputs kept): ${(r.failed.error as Error).message}`);
  },

  async fsck() {
    if (!isProjectDir(projectDir)) fail(`no project.json in ${projectDir}`);
    const findings = fsck(projectDir, { repair: Boolean(opts.repair) });
    for (const f of findings) {
      console.log(`${f.repaired ? '✔ repaired' : f.repairable ? '✘ repairable' : '✘'} ${f.file}: ${f.message}${f.repaired ? `\n    ${f.repaired}` : ''}`);
    }
    const remaining = findings.filter((f) => !f.repaired);
    if (remaining.length === 0) {
      console.log(findings.length ? 'All findings repaired. Run "sde verify" to check replay.' : 'No file-level problems found. Run "sde verify" to check replay.');
      return;
    }
    fail(`${remaining.length} problem(s) remain${remaining.some((f) => f.repairable) ? ' (some can be fixed with --repair)' : ''}`);
  },

  async verify() {
    const e = await open();
    let ok = true;
    for (const b of await e.history.branches()) {
      const seqs = new Set([...(await e.history.snapshots(b.id)).map((s) => s.seq), await e.history.headSeq(b.id)]);
      for (const seq of seqs) {
        const at: HistoryPoint = { seq };
        const viaSnap = await e.history.reconstruct(b.id, at);
        const scratch = await e.history.replayFromScratch(b.id, at);
        const same = deepEqual(viaSnap.state, scratch);
        ok &&= same;
        console.log(`${same ? '✔' : '✘'} ${b.id}#${viaSnap.seq}: snapshot@${viaSnap.fromSnapshot}+replay ${same ? '==' : '!='} full replay`);
      }
      const issues = e.model.validateState(e.project.definitions, await e.state(b.id));
      ok &&= issues.length === 0;
      for (const i of issues) console.log(`✘ ${b.id} ${i.path}: ${i.message}`);
    }
    if (!ok) fail('verification failed');
    console.log('All branches verified.');
  },

  async export([file]) {
    if (!file) fail('usage: sde export <file.json>');
    await open();
    const bundle = await exportBundle(fsStores(projectDir));
    writeFileSync(file, JSON.stringify(bundle, null, 2) + '\n');
    const n = Object.values(bundle.events).reduce((a, x) => a + x.length, 0);
    out(`Exported "${bundle.project.name}" (${bundle.branches.length} branches, ${n} events) to ${file}`);
  },

  async import([file, dir]) {
    if (!file || !dir) fail('usage: sde import <file.json> <dir> [--new-id]');
    const target = resolve(dir);
    if (existsSync(target) && readdirSync(target).length > 0) fail(`${target} is not empty`);
    const bundle = json(readFileSync(file, 'utf8'), file);
    // importBundle validates everything in memory before writing anything.
    const e = await importBundle(bundle, registry, fsStores(target), { newId: Boolean(opts['new-id']), ...(opts.name ? { name: opts.name } : {}) });
    out(`Imported "${e.project.name}" (${e.project.id}) into ${target}`);
  },

  async duplicate([dir]) {
    if (!dir) fail('usage: sde duplicate <dir> [--name <name>]');
    const e = await open();
    const target = resolve(dir);
    if (existsSync(target) && readdirSync(target).length > 0) fail(`${target} is not empty`);
    const bundle = await exportBundle(fsStores(projectDir));
    const copy = await importBundle(bundle, registry, fsStores(target), { newId: true, name: opts.name ?? `${e.project.name} (copy)` });
    out(`Duplicated into ${target} as "${copy.project.name}" (${copy.project.id})`);
  },

  async demo() {
    const dir = opts.project ? projectDir : mkdtempSync(join(tmpdir(), 'sde-demo-'));
    if (existsSync(dir) && readdirSync(dir).length > 0) fail(`${dir} is not empty`);
    console.log(`Plan.md §10 proof of concept (project dir: ${dir})\n`);
    const report = await runDemo(fsStores(dir), (l) => console.log(l));
    // Reopen from disk to prove persistence, and round-trip through export/import.
    const reopened = (await Engine.open(registry, fsStores(dir))) as EcsEngine;
    const reopenOk = deepEqual(await reopened.state('alt'), await reopened.history.replayFromScratch('alt'));
    const importDir = mkdtempSync(join(tmpdir(), 'sde-demo-import-'));
    const imported = (await importBundle(await exportBundle(fsStores(dir)), registry, fsStores(importDir))) as EcsEngine;
    const roundTrip = deepEqual(imported.project.definitions, reopened.project.definitions) && deepEqual(await imported.state('alt'), await reopened.state('alt'));
    console.log(`  ${reopenOk ? '✔' : '✘'} reopened from disk; alt head equals full replay`);
    console.log(`  ${roundTrip ? '✔' : '✘'} export → import preserves definitions and history`);
    rmSync(importDir, { recursive: true, force: true });
    const ok = report.ok && reopenOk && roundTrip;
    if (!opts.keep && !opts.project) rmSync(dir, { recursive: true, force: true });
    else console.log(`\nProject kept at ${dir} — try: sde info --project ${dir}`);
    console.log(`\n${ok ? 'PROOF OF CONCEPT OK' : 'PROOF OF CONCEPT FAILED'}`);
    if (!ok) process.exitCode = 1;
  },
};

function need(v: string | undefined, what: string): string {
  if (v === undefined || v === '') fail(`missing ${what}`);
  return v;
}

function describeField(d: unknown): string {
  const f = normalizeFieldDef(d);
  return f.type === 'vector' ? `vector${f.size}` : f.type;
}

function summarize(payload: unknown): string {
  const p = { ...(payload as Record<string, unknown>) };
  const parts: string[] = [];
  if (p.entity) parts.push(String(p.entity));
  if (p.component) parts.push(p.field ? `${String(p.component)}.${String(p.field)}` : String(p.component));
  if ('value' in p) parts.push(`= ${JSON.stringify(p.value)}`);
  if ('previous' in p) parts.push(`(was ${JSON.stringify(p.previous)})`);
  if ('tick' in p) parts.push(`tick ${String(p.tick)}`);
  if (p.cause) parts.push(`[${String(p.cause)}]`);
  return parts.join(' ');
}

async function main() {
  const [cmd, ...args] = positionals;
  if (!cmd || opts.help || cmd === 'help') {
    console.log(USAGE);
    return;
  }
  const handler = commands[cmd];
  if (!handler) fail(`unknown command "${cmd}" (see sde help)`);
  await handler(args);
}

main().catch((err: unknown) => {
  if (err instanceof SdeError) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } else {
    console.error(err);
    process.exitCode = 2;
  }
});
