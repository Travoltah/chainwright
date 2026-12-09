/**
 * Writes evidence to files for --evidence: each step's screenshots, browser transcripts, requests and queries, and
 * each run's browser video and Playwright trace.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BINARY_EVIDENCE, type DatasetRunResult, type Evidence, type RunResult, type SuiteRunResult } from '@chainwright/engine';

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'evidence';
}

function runs(report: RunResult | DatasetRunResult | SuiteRunResult): { dir: string[]; result: RunResult }[] {
  const of = (r: RunResult | DatasetRunResult): { dir: string[]; result: RunResult }[] =>
    'rows' in r ? r.rows.map((row) => ({ dir: [r.flowId, `row-${row.row}`], result: row.result })) : [{ dir: [r.flowId], result: r }];
  return 'flows' in report ? report.flows.flatMap((f) => of(f.result)) : of(report);
}

/** True when a run kept a browser video or trace (web.video, web.trace). */
export function hasRecordings(report: RunResult | DatasetRunResult | SuiteRunResult): boolean {
  return runs(report).some(({ result }) => (result.evidence?.length ?? 0) > 0);
}

/**
 * Layout: <dir>/<flow id>[/row-<n>]/<step id>-<n>-<label>.png|.txt, and run-<n>-<label>.webm|.zip for the run's
 * browser video and trace. Returns the number of files written.
 */
export async function writeEvidence(report: RunResult | DatasetRunResult | SuiteRunResult, dir: string, cwd: string): Promise<number> {
  let written = 0;
  for (const { dir: parts, result } of runs(report)) {
    const folder = resolve(cwd, dir, ...parts.map(slug));
    const files = [
      ...result.steps.flatMap((step) => step.evidence.map((e, i) => ({ name: fileName(step.id, i + 1, e), e }))),
      ...(result.evidence ?? []).map((e, i) => ({ name: fileName('run', i + 1, e), e })),
    ];
    if (files.length === 0) continue;
    await mkdir(folder, { recursive: true });
    for (const { name, e } of files) {
      await writeFile(join(folder, name), ...content(e));
      written++;
    }
  }
  return written;
}

const EXTENSIONS: Partial<Record<Evidence['kind'], string>> = { screenshot: 'png', video: 'webm', trace: 'zip' };

function fileName(stepId: string, n: number, e: Evidence): string {
  return `${slug(stepId)}-${n}-${slug(e.label)}.${EXTENSIONS[e.kind] ?? 'txt'}`;
}

function content(e: Evidence): [string | Buffer] {
  return BINARY_EVIDENCE.has(e.kind) ? [Buffer.from(e.content, 'base64')] : [`${e.label}\n\n${e.content}\n`];
}
