import type { Engine } from '../../core/execution/engine.js';
import type { EcsDefinitions, EcsInput, EcsState } from './types.js';

export interface RunResult {
  state: EcsState;
  ticksRun: number;
  warnings: string[];
  /** Set when a tick failed. Ticks before it are committed; the failing tick is rolled back. */
  error?: unknown;
}

/**
 * Run `ticks` ticks, committing in chunks (one durable append per chunk). Each tick is still
 * all-or-nothing: a failing tick is rolled back and the ticks before it are kept.
 */
export async function runEcsTicks(
  engine: Engine<EcsDefinitions, EcsState, EcsInput>,
  branch: string,
  ticks: number,
  opts: { chunk?: number } = {},
): Promise<RunResult> {
  const chunk = Math.max(1, opts.chunk ?? 32);
  let state = await engine.state(branch);
  let ticksRun = 0;
  const warnings: string[] = [];
  while (ticksRun < ticks) {
    const n = Math.min(chunk, ticks - ticksRun);
    let r;
    try {
      r = await engine.dispatchBatch(branch, Array.from({ length: n }, () => ({ kind: 'tick' }) as const), { atomic: false });
    } catch (error) {
      return { state, ticksRun, warnings, error }; // first tick of the chunk failed: nothing from this chunk committed
    }
    state = r.state;
    ticksRun += r.applied;
    warnings.push(...r.warnings);
    if (r.failed) return { state, ticksRun, warnings, error: r.failed.error };
  }
  return { state, ticksRun, warnings };
}
