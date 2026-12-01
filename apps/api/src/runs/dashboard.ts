/**
 * The project dashboard (build plan slice 4.7): recent runs, the pass rate of each business process (flow) and the
 * flows whose latest result is not a pass, worked out from the summaries of the runs in a time window.
 */
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import type { Run } from '../db/types.js';
import { DATABASE } from '../injection.js';
import { findProject } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { RUN_COLUMNS, runView, type RunRow, type RunView } from './runs.controller.js';

/** Runs read for one dashboard, newest first; older runs in the window are left out (and `limited` says so). */
export const DASHBOARD_RUN_LIMIT = 500;
/** Results of one flow kept for its history strip, newest first. */
export const HISTORY = 10;
const RECENT = 8;

export const DashboardQuery = z.strictObject({
  days: z.coerce.number().int().min(1, 'days is at least 1').max(90, 'days is at most 90').optional(),
});
type DashboardQuery = z.infer<typeof DashboardQuery>;

export type FlowStatus = 'passed' | 'failed' | 'incomplete';

export interface ProcessResult {
  status: FlowStatus;
  runId: string;
  /** When the run finished (or started, for a run without a finish time). */
  at: string;
}

export interface ProcessView {
  file: string;
  flowId: string;
  /** The flow's name in its latest result. */
  name: string;
  /** The folder the flow file is in; empty for the project's top folder. */
  folder: string;
  /** How many results the window has for this flow (one per run it was part of). */
  results: number;
  passed: number;
  /** passed / results, 0 to 1. */
  passRate: number;
  last: ProcessResult;
  /** When it last passed, in the window; null when it has not. */
  lastPassedAt: string | null;
  /** Up to ten latest results, newest first. */
  history: ProcessResult[];
}

export interface FailingStep {
  stepId: string;
  label: string | null;
  message: string | null;
}

export interface FailingView extends ProcessView {
  /** The first step that failed in its latest run; null when the run has no failed step for it. */
  failedStep: FailingStep | null;
}

export interface Dashboard {
  days: number;
  since: string;
  /** True when the window has more runs than the dashboard reads, so the oldest are left out. */
  limited: boolean;
  runs: {
    total: number;
    byStatus: Record<Run['status'], number>;
    /** Passed runs out of finished ones (cancelled runs left out); null when none finished. */
    passRate: number | null;
  };
  recent: RunView[];
  /** Every flow that ran in the window, by folder then name. */
  processes: ProcessView[];
  /** Flows whose latest result is failed or incomplete, the most recent first. */
  failing: FailingView[];
}

interface SummaryFlow {
  file?: unknown;
  flowId?: unknown;
  flowName?: unknown;
  status?: unknown;
}

const FLOW_STATUSES: readonly string[] = ['passed', 'failed', 'incomplete'];

function summaryFlows(summary: Record<string, unknown> | null): { file: string; flowId: string; name: string; status: FlowStatus }[] {
  const flows = summary?.['flows'];
  if (!Array.isArray(flows)) return [];
  return (flows as SummaryFlow[]).flatMap((f) =>
    typeof f.file === 'string' && typeof f.status === 'string' && FLOW_STATUSES.includes(f.status)
      ? [{ file: f.file, flowId: typeof f.flowId === 'string' ? f.flowId : '', name: typeof f.flowName === 'string' ? f.flowName : f.file, status: f.status as FlowStatus }]
      : [],
  );
}

const folderOf = (file: string): string => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');

/** Works out the dashboard from runs, newest first. Pure, so it is tested without a database; failedStep starts null. */
export function buildDashboard(
  rows: RunRow[],
  options: { days: number; since: Date; limited: boolean; slug: string },
): Dashboard {
  const byStatus: Record<Run['status'], number> = { queued: 0, running: 0, passed: 0, failed: 0, incomplete: 0, cancelled: 0, error: 0 };
  for (const r of rows) byStatus[r.status] += 1;
  const finished = byStatus.passed + byStatus.failed + byStatus.incomplete + byStatus.error;

  const processes = new Map<string, ProcessView>();
  for (const r of rows) {
    const at = (r.finished_at ?? r.started_at ?? r.queued_at).toISOString();
    for (const f of summaryFlows(r.summary)) {
      const result: ProcessResult = { status: f.status, runId: r.id, at };
      const seen = processes.get(f.file);
      if (!seen) {
        processes.set(f.file, {
          file: f.file,
          flowId: f.flowId,
          name: f.name,
          folder: folderOf(f.file),
          results: 1,
          passed: f.status === 'passed' ? 1 : 0,
          passRate: 0,
          last: result,
          lastPassedAt: f.status === 'passed' ? at : null,
          history: [result],
        });
        continue;
      }
      // A run can hold the same flow once per dataset row; the summary has one result per flow, so one per run.
      seen.results += 1;
      if (f.status === 'passed') {
        seen.passed += 1;
        seen.lastPassedAt ??= at;
      }
      if (seen.history.length < HISTORY) seen.history.push(result);
    }
  }
  const list = [...processes.values()]
    .map((p) => ({ ...p, passRate: p.passed / p.results }))
    .sort((a, b) => a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
  const failing = list
    .filter((p) => p.last.status !== 'passed')
    .sort((a, b) => b.last.at.localeCompare(a.last.at) || a.name.localeCompare(b.name))
    .map((p): FailingView => ({ ...p, failedStep: null }));

  return {
    days: options.days,
    since: options.since.toISOString(),
    limited: options.limited,
    runs: { total: rows.length, byStatus, passRate: finished === 0 ? null : byStatus.passed / finished },
    recent: rows.slice(0, RECENT).map((r) => runView(r, options.slug)),
    processes: list,
    failing,
  };
}

@Controller('projects/:projectId/dashboard')
export class DashboardController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async read(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(DashboardQuery, 'query string')) query: DashboardQuery,
  ): Promise<Dashboard> {
    const project = await findProject(this.db, ref, principal);
    const days = query.days ?? 30;
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.db
      .selectFrom('runs')
      .select(RUN_COLUMNS)
      .where('project_id', '=', project.id)
      .where('queued_at', '>=', since)
      .orderBy('queued_at', 'desc')
      .orderBy('id', 'desc')
      .limit(DASHBOARD_RUN_LIMIT + 1)
      .execute();
    const limited = rows.length > DASHBOARD_RUN_LIMIT;
    const runs = rows.slice(0, DASHBOARD_RUN_LIMIT);

    // The first failed step of each flow whose latest result is not a pass.
    const dashboard = buildDashboard(runs, { days, since, limited, slug: project.slug });
    for (const p of dashboard.failing) {
      const step = await this.db
        .selectFrom('run_steps')
        .select(['step_id', 'label', 'message'])
        .where('run_id', '=', p.last.runId)
        .where('flow_file', '=', p.file)
        .where('status', 'in', ['failed', 'error', 'not_compiled'])
        .orderBy('position')
        .limit(1)
        .executeTakeFirst();
      if (step) p.failedStep = { stepId: step.step_id, label: step.label, message: step.message };
    }
    return dashboard;
  }
}
