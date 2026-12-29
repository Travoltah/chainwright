/**
 * A finished run's results for the tests mapped to cases in a test management tool: TestRail (build plan 15.2,
 * ADR 0053), Zephyr Scale (15.3) and Xray (15.3b). Each tool says how a test maps to its cases; the rest is the same.
 */
import type { RunStep } from '../db/types.js';
import { failingTests } from './jira.js';

interface SummaryFlow {
  file?: string | null;
  flowId?: string;
  flowName?: string;
  requirement?: string;
  status?: string;
  durationMs?: number;
  rows?: { status?: string }[];
}

/** One mapped test's result, with `ref` the case it maps to. */
export interface MappedResult<K> {
  ref: K;
  /** The test's file, or its flow id when it has no file. */
  test: string;
  flowName: string;
  status: 'passed' | 'failed' | 'incomplete';
  durationMs: number;
  /** For a failed test: the failing step and why, in plain words. */
  step: string | null;
  cause: string | null;
  /** For a test with a dataset: how many rows passed, of how many. */
  rows: { passed: number; total: number } | null;
}

/** Whether a link names a case for a test: by its file, then its flow id. */
export function linkedCase<K>(cases: Record<string, K>, test: string, flowId: string | undefined): K | undefined {
  return Object.hasOwn(cases, test) ? cases[test] : flowId && Object.hasOwn(cases, flowId) ? cases[flowId] : undefined;
}

/** The results of a finished run for the tests `caseOf` maps to a case, in run order. */
export function mappedResults<K>(
  caseOf: (test: string, flowId: string | undefined, requirement: string | undefined) => K | undefined,
  summary: Record<string, unknown> | null,
  steps: Pick<RunStep, 'flow_file' | 'flow_id' | 'label' | 'step_id' | 'message' | 'outputs' | 'row_label' | 'status'>[],
): MappedResult<K>[] {
  const flows = ((summary ?? {}) as { flows?: SummaryFlow[] }).flows ?? [];
  const failures = new Map(failingTests(steps, summary).map((f) => [f.test, f]));
  const out: MappedResult<K>[] = [];
  for (const f of flows) {
    const test = f.file ?? f.flowId ?? '';
    const ref = caseOf(test, f.flowId, f.requirement);
    if (ref === undefined) continue;
    const status = f.status === 'passed' ? 'passed' : f.status === 'incomplete' ? 'incomplete' : 'failed';
    const failure = status === 'failed' ? (failures.get(test) ?? (f.flowId ? failures.get(f.flowId) : undefined)) : undefined;
    out.push({
      ref,
      test,
      flowName: f.flowName ?? test,
      status,
      durationMs: f.durationMs ?? 0,
      step: failure?.step ?? null,
      cause: failure?.cause ?? null,
      rows: f.rows ? { passed: f.rows.filter((r) => r.status === 'passed').length, total: f.rows.length } : null,
    });
  }
  return out;
}
