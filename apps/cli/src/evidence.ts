/** Writes step evidence (screenshots, browser transcripts, requests, queries) to files for --evidence. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatasetRunResult, Evidence, RunResult, SuiteRunResult } from '@chainwright/engine';

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'evidence';
}

function runs(report: RunResult | DatasetRunResult | SuiteRunResult): { dir: string[]; result: RunResult }[] {
  const of = (r: RunResult | DatasetRunResult): { dir: string[]; result: RunResult }[] =>
    'rows' in r ? r.rows.map((row) => ({ dir: [r.flowId, `row-${row.row}`], result: row.result })) : [{ dir: [r.flowId], result: r }];
  return 'flows' in report ? report.flows.flatMap((f) => of(f.result)) : of(report);
}

/**
 * Layout: <dir>/<flow id>[/row-<n>]/<step id>-<n>-<label>.png|.txt
 * Returns the number of files written.
 */
export async function writeEvidence(report: RunResult | DatasetRunResult | SuiteRunResult, dir: string, cwd: string): Promise<number> {
  let written = 0;
  for (const { dir: parts, result } of runs(report)) {
    const folder = resolve(cwd, dir, ...parts.map(slug));
    for (const step of result.steps) {
      if (step.evidence.length === 0) continue;
      await mkdir(folder, { recursive: true });
      for (const [i, e] of step.evidence.entries()) {
        await writeFile(join(folder, fileName(step.id, i + 1, e)), ...content(e));
        written++;
      }
    }
  }
  return written;
}

function fileName(stepId: string, n: number, e: Evidence): string {
  return `${slug(stepId)}-${n}-${slug(e.label)}.${e.kind === 'screenshot' ? 'png' : 'txt'}`;
}

function content(e: Evidence): [string | Buffer] {
  return e.kind === 'screenshot' ? [Buffer.from(e.content, 'base64')] : [`${e.label}\n\n${e.content}\n`];
}
