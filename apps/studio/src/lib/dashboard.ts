/** The project dashboard as the API sends it (GET /v1/projects/:id/dashboard), and how the studio shows it. */
import type { Run, RunStatus } from './runs.ts';

export type FlowStatus = 'passed' | 'failed' | 'incomplete';

export interface ProcessResult {
  status: FlowStatus;
  runId: string;
  at: string;
}

export interface Process {
  file: string;
  flowId: string;
  name: string;
  folder: string;
  results: number;
  passed: number;
  passRate: number;
  last: ProcessResult;
  lastPassedAt: string | null;
  /** Newest first. */
  history: ProcessResult[];
}

export interface Failing extends Process {
  failedStep: { stepId: string; label: string | null; message: string | null } | null;
}

export interface Dashboard {
  days: number;
  since: string;
  limited: boolean;
  runs: { total: number; byStatus: Record<RunStatus, number>; passRate: number | null };
  recent: Run[];
  processes: Process[];
  failing: Failing[];
}

/** The windows the dashboard offers, in days. */
export const WINDOWS = [7, 30, 90] as const;

/** The window to show: one of WINDOWS, 30 when the address asks for anything else. */
export function windowFrom(value: string | undefined): number {
  const n = Number(value);
  return (WINDOWS as readonly number[]).includes(n) ? n : 30;
}

/** "100%", "67%", "0%"; rounded down, so a flow that failed once never shows as 100%. */
export function percent(rate: number): string {
  return `${Math.floor(rate * 100 + 1e-9)}%`;
}

/** Green from 95%, amber from 80%, red below. */
export function rateTone(rate: number): 'good' | 'warn' | 'bad' {
  return rate >= 0.95 ? 'good' : rate >= 0.8 ? 'warn' : 'bad';
}

const FLOW_LABELS: Record<FlowStatus, [string, 'good' | 'bad' | 'warn']> = {
  passed: ['Passed', 'good'],
  failed: ['Failed', 'bad'],
  incomplete: ['Incomplete', 'warn'],
};

export function flowStatus(s: FlowStatus): { label: string; tone: 'good' | 'bad' | 'warn' } {
  const [label, tone] = FLOW_LABELS[s] ?? [s, 'warn'];
  return { label, tone };
}

/** Business processes grouped by the folder they are in, in the API's order (folder, then name). */
export function byFolder(processes: Process[]): { folder: string; processes: Process[] }[] {
  const groups: { folder: string; processes: Process[] }[] = [];
  for (const p of processes) {
    const last = groups.at(-1);
    if (last && last.folder === p.folder) last.processes.push(p);
    else groups.push({ folder: p.folder, processes: [p] });
  }
  return groups;
}

/** Oldest first, so the strip reads left to right like a timeline. */
export const timeline = (p: Process): ProcessResult[] => [...p.history].reverse();

/** The test page of a flow file. */
export const testHref = (project: string, file: string): string => `/projects/${encodeURIComponent(project)}/tests/${file.split('/').map(encodeURIComponent).join('/')}`;

/** What a failing flow's first failed step says, in one line. */
export function failureLine(f: Failing): string {
  if (!f.failedStep) return f.last.status === 'incomplete' ? 'Some steps did not run.' : 'The run has no failed step for this test.';
  const where = f.failedStep.label ? `${f.failedStep.label} (${f.failedStep.stepId})` : f.failedStep.stepId;
  return f.failedStep.message ? `${where}: ${f.failedStep.message}` : `${where} failed.`;
}

/** Headline numbers: runs, finished-run pass rate, processes passing on their latest result, failing now. */
export function headline(d: Dashboard): { runs: number; runPassRate: string; passingNow: number; processes: number; failing: number } {
  return {
    runs: d.runs.total,
    runPassRate: d.runs.passRate === null ? '–' : percent(d.runs.passRate),
    passingNow: d.processes.length - d.failing.length,
    processes: d.processes.length,
    failing: d.failing.length,
  };
}
