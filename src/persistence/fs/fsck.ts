import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { checksum } from '../../core/json.js';
import { inspectEventLog } from './index.js';

export interface FsckFinding {
  file: string;
  message: string;
  /** Whether `repair` can fix it without losing committed history. */
  repairable: boolean;
  repaired?: string;
}

/**
 * File-level consistency check of a project directory. With `repair`, applies only safe,
 * explicit fixes, keeping a backup of anything it changes:
 *  - an event log whose only damage is an incomplete trailing batch is truncated to its last
 *    committed batch (original kept as <file>.bak-<n>);
 *  - an unreadable or checksum-failing snapshot (derived data) is renamed to <file>.corrupt.
 * Damage in the middle of a log is never repaired automatically.
 */
export function fsck(dir: string, opts: { repair?: boolean } = {}): FsckFinding[] {
  const findings: FsckFinding[] = [];
  for (const f of ['project.json', 'branches.json']) {
    const path = join(dir, f);
    if (!existsSync(path)) findings.push({ file: path, message: 'missing', repairable: false });
    else {
      try {
        JSON.parse(readFileSync(path, 'utf8'));
      } catch (err) {
        findings.push({ file: path, message: `not valid JSON: ${(err as Error).message}`, repairable: false });
      }
    }
  }

  const eventsDir = join(dir, 'events');
  for (const f of existsSync(eventsDir) ? readdirSync(eventsDir).filter((x) => x.endsWith('.jsonl')).sort() : []) {
    const path = join(eventsDir, f);
    const text = readFileSync(path, 'utf8');
    const r = inspectEventLog(text, f.slice(0, -'.jsonl'.length));
    if (!r.problem) continue;
    const finding: FsckFinding = {
      file: `${path}:${r.problem.line}`,
      message: `${r.problem.message}${r.problem.tailOnly ? ` (${r.totalBytes - r.committedBytes} uncommitted trailing bytes)` : ''}`,
      repairable: r.problem.tailOnly,
    };
    if (opts.repair && r.problem.tailOnly) {
      let n = 1;
      while (existsSync(`${path}.bak-${n}`)) n++;
      copyFileSync(path, `${path}.bak-${n}`);
      truncateSync(path, r.committedBytes);
      finding.repaired = `truncated to last committed batch (seq ${r.records.at(-1)?.seq ?? 'none'}); backup at ${path}.bak-${n}`;
    }
    findings.push(finding);
  }

  const snapsDir = join(dir, 'snapshots');
  for (const branch of existsSync(snapsDir) ? readdirSync(snapsDir).sort() : []) {
    for (const f of readdirSync(join(snapsDir, branch)).filter((x) => /^\d+\.json$/.test(x))) {
      const path = join(snapsDir, branch, f);
      let problem: string | undefined;
      try {
        const text = readFileSync(path, 'utf8');
        const nl = text.indexOf('\n');
        const header = JSON.parse(text.slice(0, nl)) as { seq: number; branchId: string; checksum: string };
        const state = JSON.parse(text.slice(nl + 1));
        if (header.branchId !== branch || `${header.seq}.json` !== f) problem = 'header does not match file location';
        else if (checksum(state) !== header.checksum) problem = 'checksum mismatch';
      } catch {
        problem = 'unreadable snapshot (old format or damaged)';
      }
      if (!problem) continue;
      const finding: FsckFinding = { file: path, message: problem, repairable: true };
      if (opts.repair) {
        renameSync(path, `${path}.corrupt`);
        finding.repaired = `moved aside to ${path}.corrupt (snapshots are rebuilt from events)`;
      }
      findings.push(finding);
    }
  }
  return findings;
}
