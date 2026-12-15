/**
 * Out-of-band performance benchmark runner (not part of build or test).
 *
 *   npm run bench                         run all scenarios, compare with bench/baseline.json
 *   npm run bench -- --filter tick        only scenarios whose name contains "tick"
 *   npm run bench -- --scale 0.2          smaller sizes for a quick look (not comparable to scale 1)
 *   npm run bench -- --save-baseline      write results as the new bench/baseline.json
 *   npm run bench -- --baseline other.json --fail-on-regression
 *
 * Every run is also saved to bench/results/<timestamp>-<sha>.json (gitignored) for later comparison.
 * Numbers are machine-specific: only compare runs from the same machine, Node version and scale.
 */
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { scenarios, type Scenario } from './scenarios.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BENCH_DIR = join(ROOT, 'bench');

const { values: opts } = parseArgs({
  options: {
    filter: { type: 'string', short: 'f' },
    iterations: { type: 'string', short: 'i' },
    warmup: { type: 'string' },
    scale: { type: 'string' },
    baseline: { type: 'string' },
    'save-baseline': { type: 'boolean' },
    'no-compare': { type: 'boolean' },
    threshold: { type: 'string' },
    'fail-on-regression': { type: 'boolean' },
    json: { type: 'boolean' },
    list: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

export interface Stats {
  unit: 'ms';
  median: number;
  p95: number;
  min: number;
  max: number;
  mean: number;
  samples: number;
  /** Plan.md §8 target, when one applies. */
  target?: number;
  /** Ops measured per sample (e.g. 500 commands), stats are per op. */
  opsPerSample: number;
  heapUsedMB: number;
}

export interface BenchFile {
  meta: {
    date: string;
    git: { sha: string; dirty: boolean };
    node: string;
    platform: string;
    cpu: string;
    cpus: number;
    memGB: number;
    scale: number;
    iterations: number;
  };
  results: Record<string, Stats>;
}

function git(cmd: string): string {
  try {
    return execSync(`git ${cmd}`, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function stats(samples: number[], opsPerSample: number, target: number | undefined, heapUsedMB: number): Stats {
  const perOp = samples.map((s) => s / opsPerSample).sort((a, b) => a - b);
  const q = (p: number) => perOp[Math.min(perOp.length - 1, Math.floor(p * perOp.length))]!;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    unit: 'ms',
    median: round(q(0.5)),
    p95: round(q(0.95)),
    min: round(perOp[0]!),
    max: round(perOp.at(-1)!),
    mean: round(perOp.reduce((a, b) => a + b, 0) / perOp.length),
    samples: perOp.length,
    opsPerSample,
    heapUsedMB: Math.round(heapUsedMB),
    ...(target !== undefined ? { target } : {}),
  };
}

const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});

async function runScenario(s: Scenario, scale: number, iterations: number, warmup: number): Promise<Stats> {
  const dir = mkdtempSync(join(tmpdir(), 'sde-bench-'));
  try {
    const ctx = await s.setup({ dir, scale });
    const samples: number[] = [];
    let heap = 0;
    for (let i = 0; i < warmup + iterations; i++) {
      await ctx.beforeEach?.();
      gc();
      const t0 = performance.now();
      await ctx.run();
      const elapsed = performance.now() - t0;
      heap = Math.max(heap, process.memoryUsage().heapUsed / 1024 / 1024);
      if (i >= warmup) samples.push(elapsed);
    }
    await ctx.teardown?.();
    return stats(samples, ctx.opsPerSample ?? 1, s.target, heap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fmt(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  if (ms >= 0.1) return `${ms.toFixed(2)} ms`;
  return `${(ms * 1000).toFixed(1)} µs`;
}

function pad(s: string, n: number, left = false) {
  return left ? s.padStart(n) : s.padEnd(n);
}

interface Comparison {
  name: string;
  delta: number;
  verdict: 'regression' | 'improvement' | 'same' | 'new';
}

function compare(current: BenchFile, base: BenchFile, threshold: number): Comparison[] {
  return Object.entries(current.results).map(([name, cur]) => {
    const b = base.results[name];
    if (!b) return { name, delta: 0, verdict: 'new' as const };
    const delta = (cur.median - b.median) / b.median;
    // Ignore sub-50µs absolute differences: below the timer/noise floor for these scenarios.
    const meaningful = Math.abs(cur.median - b.median) > 0.05;
    const verdict = meaningful && delta > threshold ? 'regression' : meaningful && delta < -threshold ? 'improvement' : 'same';
    return { name, delta, verdict };
  });
}

async function main() {
  if (opts.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]!.replace(/^\/\*\*?|^ \* ?/gm, ''));
    return;
  }
  const scale = Number(opts.scale ?? 1);
  const iterations = Number(opts.iterations ?? 7);
  const warmup = Number(opts.warmup ?? 1);
  const threshold = Number(opts.threshold ?? 0.15);
  const selected = scenarios.filter((s) => !opts.filter || s.name.includes(opts.filter));
  if (opts.list) {
    for (const s of scenarios) console.log(`${pad(s.name, 34)} ${s.description}`);
    return;
  }
  if (selected.length === 0) throw new Error(`no scenario matches "${opts.filter}" (see --list)`);
  if (!(globalThis as { gc?: unknown }).gc) console.error('note: run with node --expose-gc for steadier numbers (npm run bench does this)');

  const out: BenchFile = {
    meta: {
      date: new Date().toISOString(),
      git: { sha: git('rev-parse --short HEAD') || 'unknown', dirty: git('status --porcelain -- src bench') !== '' },
      node: process.version,
      platform: `${platform()} ${process.arch}`,
      cpu: cpus()[0]?.model ?? 'unknown',
      cpus: cpus().length,
      memGB: Math.round(totalmem() / 1024 ** 3),
      scale,
      iterations,
    },
    results: {},
  };

  const baselinePath = resolve(opts.baseline ?? join(BENCH_DIR, 'baseline.json'));
  const base: BenchFile | undefined = !opts['no-compare'] && existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : undefined;

  if (!opts.json) {
    console.log(`sde benchmarks — ${out.meta.git.sha}${out.meta.git.dirty ? '+dirty' : ''}, node ${out.meta.node}, ${out.meta.cpus}× ${out.meta.cpu}, scale ${scale}, ${iterations} iterations`);
    if (base) {
      console.log(`comparing with ${baselinePath} (${base.meta.git.sha}${base.meta.git.dirty ? '+dirty' : ''}, ${base.meta.date.slice(0, 10)}), threshold ±${threshold * 100}%`);
      const mismatch = (['node', 'cpu', 'scale'] as const).filter((k) => base.meta[k] !== out.meta[k]);
      if (mismatch.length) console.log(`warning: baseline differs in ${mismatch.join(', ')}: deltas are not meaningful`);
    }
    console.log('');
    console.log(`${pad('scenario', 34)}${pad('median', 11, true)}${pad('p95', 11, true)}${pad('target', 10, true)}${pad('heap', 8, true)}${base ? pad('vs base', 22, true) : ''}`);
  }

  for (const s of selected) {
    const r = await runScenario(s, scale, iterations, warmup);
    out.results[s.name] = r;
    if (!opts.json) {
      const targetCol = r.target === undefined ? '' : `${r.median <= r.target ? '✔' : '✘'} ${fmt(r.target)}`;
      let cmp = '';
      if (base) {
        const c = compare({ ...out, results: { [s.name]: r } }, base, threshold)[0]!;
        cmp = c.verdict === 'new' ? 'new' : `${c.delta >= 0 ? '+' : ''}${(c.delta * 100).toFixed(1)}% ${c.verdict === 'regression' ? '▲ SLOWER' : c.verdict === 'improvement' ? '▼ faster' : '  same'}`;
      }
      console.log(`${pad(s.name, 34)}${pad(fmt(r.median), 11, true)}${pad(fmt(r.p95), 11, true)}${pad(targetCol, 10, true)}${pad(`${r.heapUsedMB}MB`, 8, true)}${base ? pad(cmp, 22, true) : ''}`);
    }
  }

  const resultsDir = join(BENCH_DIR, 'results');
  mkdirSync(resultsDir, { recursive: true });
  const file = join(resultsDir, `${out.meta.date.replace(/[:.]/g, '-')}-${out.meta.git.sha}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  if (opts['save-baseline']) {
    // Merge so a filtered run only updates the scenarios it measured.
    const merged: BenchFile = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : { meta: out.meta, results: {} };
    merged.meta = out.meta;
    Object.assign(merged.results, out.results);
    writeFileSync(baselinePath, JSON.stringify(merged, null, 2) + '\n');
  }

  const comparisons = base ? compare(out, base, threshold) : [];
  const regressions = comparisons.filter((c) => c.verdict === 'regression');
  if (opts.json) console.log(JSON.stringify({ ...out, comparisons }, null, 2));
  else {
    console.log(`\nsaved ${file}${opts['save-baseline'] ? `\nbaseline updated: ${baselinePath}` : ''}`);
    if (base) console.log(`${regressions.length} regression(s), ${comparisons.filter((c) => c.verdict === 'improvement').length} improvement(s)`);
  }
  if (regressions.length && opts['fail-on-regression']) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 2;
});
