import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { withDownloadLinks, type ArtifactStore } from '@chainwright/runs';
import { writeAudit } from '../audit.js';
import { canAccessProject, CurrentPrincipal, type Principal } from '../auth/principal.js';
import { RequireAction } from '../auth/permissions.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { Run, RunStep } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { projectFlows } from '../projects/flows.controller.js';
import { runDefects, type RunDefect } from '../projects/jira.js';
import { runTestRail, type RunTestRail } from '../projects/testrail.js';
import { runXray, type RunXray } from '../projects/xray.js';
import { runZephyr, type RunZephyr } from '../projects/zephyr.js';
import { runTriage, type TriageView } from './triage.js';
import { findProject, UUID } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { ARTIFACT_STORE, RUN_EXECUTOR, type RunExecutor } from './executor.js';
import { RunEventHub, storedEvents, type RunStreamEvent } from './events.js';
import { RunWatcher } from './watcher.js';
import { StartRunBody } from './selection.js';
import { startRun } from './start.js';

export interface RunView {
  id: string;
  project: { id: string; slug: string };
  environment: string | null;
  status: Run['status'];
  selection: Record<string, unknown>;
  /**
   * `api`, `mcp` for runs an AI assistant started through the MCP server (ADR 0046), `schedule` for runs a schedule
   * started, or `pull_request` for a pull request check.
   */
  trigger: string;
  /** The schedule that started the run; null for other runs, and after the schedule is deleted. */
  scheduleId: string | null;
  /** The pull request a pull request check ran for (slice 5.4); null for other runs. */
  pullRequest: PullRequestRun | null;
  createdBy: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Why the run ended in `error`. */
  message: string | null;
  summary: Record<string, unknown> | null;
}

/** The pull request a run checked, and the commit it ran. */
export interface PullRequestRun {
  /** The Git host: github or gitlab. Runs from before GitLab (slice 24.2c) stored none and were GitHub's. */
  provider: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  commit: string;
  author: string | null;
}

/** The pull request in `runs.trigger_details`, for a run a pull request started. */
export function pullRequestRun(trigger: string, details: Record<string, unknown> | null): PullRequestRun | null {
  if (trigger !== 'pull_request' || !details) return null;
  const d = details as Partial<PullRequestRun>;
  if (typeof d.number !== 'number' || typeof d.commit !== 'string') return null;
  return { provider: typeof d.provider === 'string' ? d.provider : 'github', repository: d.repository ?? '', number: d.number, title: d.title ?? '', url: d.url ?? '', commit: d.commit, author: d.author ?? null };
}

export interface StepView {
  position: number;
  file: string | null;
  flowId: string;
  row: number | null;
  rowLabel: string | null;
  phase: RunStep['phase'];
  stepId: string;
  label: string | null;
  channel: string;
  status: RunStep['status'];
  attempts: number;
  startedAt: string | null;
  durationMs: number;
  message: string | null;
  assertions: unknown[];
  extracted: Record<string, unknown>;
  evidence: unknown[];
  /** What healing found when a web action's element was missing (ADR 0048); null when it did not look. */
  heal: unknown;
  /** The visual check that failed the step (build plan 16.1b): its screenshot has a review. Null otherwise. */
  visual: unknown;
}

/** The browser videos and Playwright traces of one flow run or data row (ADR 0038). */
export interface RecordingView {
  file: string | null;
  flowId: string;
  row: number | null;
  rowLabel: string | null;
  evidence: unknown[];
}

export interface RunDetail extends RunView {
  steps: StepView[];
  recordings: RecordingView[];
  /** The Jira issues the run filed for its failing tests (slice 5.5); empty when the project has no Jira link. */
  defects: RunDefect[];
  /** The TestRail test run the run's results went to (build plan 15.2); null when none was sent. */
  testRail: RunTestRail | null;
  /** The Zephyr Scale test cycle the run's results went to (build plan 15.3); null when none was sent. */
  zephyr: RunZephyr | null;
  /** The Xray test execution the run's results went to (build plan 15.3b); null when none was sent. */
  xray: RunXray | null;
  /** What each failing test's failure most likely is (build plan 12.5); null until the run has been triaged. */
  triage: TriageView[] | null;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** The runs columns a RunView needs (not the JUnit report or the environment snapshot). */
export const RUN_COLUMNS = ['id', 'project_id', 'environment_name', 'status', 'selection', 'trigger', 'schedule_id', 'trigger_details', 'created_by', 'queued_at', 'started_at', 'finished_at', 'message', 'summary'] as const;
export type RunRow = Pick<Run, (typeof RUN_COLUMNS)[number]>;

export function runView(r: RunRow, slug: string): RunView {
  return {
    id: r.id,
    project: { id: r.project_id, slug },
    environment: r.environment_name,
    status: r.status,
    selection: r.selection,
    trigger: r.trigger,
    scheduleId: r.schedule_id,
    pullRequest: pullRequestRun(r.trigger, r.trigger_details),
    createdBy: r.created_by,
    queuedAt: r.queued_at.toISOString(),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    message: r.message,
    summary: r.summary,
  };
}

function stepView(s: RunStep): StepView {
  const outputs = s.outputs as { assertions?: unknown[]; extracted?: Record<string, unknown>; heal?: unknown; visual?: unknown };
  return {
    position: s.position,
    file: s.flow_file,
    flowId: s.flow_id,
    row: s.row_number,
    rowLabel: s.row_label,
    phase: s.phase,
    stepId: s.step_id,
    label: s.label,
    channel: s.channel,
    status: s.status,
    attempts: s.attempts,
    startedAt: iso(s.started_at),
    durationMs: s.duration_ms,
    message: s.message,
    assertions: outputs.assertions ?? [],
    extracted: outputs.extracted ?? {},
    evidence: s.evidence,
    heal: outputs.heal ?? null,
    visual: outputs.visual ?? null,
  };
}

/** Names the client that started a run; `mcp` (the MCP server, ADR 0046) is stored as the run's trigger. */
export const CLIENT_HEADER = 'x-chainwright-client';

export const ListRunsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** The `next` value from the previous page. */
  before: z.string().regex(UUID, 'before is the next value from the previous page').optional(),
});
type ListRunsQuery = z.infer<typeof ListRunsQuery>;

/** Starting and listing a project's runs (build plan slice 1.7). */
@Controller('projects/:projectId/runs')
export class ProjectRunsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(RUN_EXECUTOR) private readonly executor: RunExecutor,
  ) {}

  /** Answers 202 straight away, or 200 with the finished run when `wait` is true. */
  @Post()
  @RequireAction('runs.start')
  async start(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Body(new ZodPipe(StartRunBody)) body: StartRunBody,
    @Headers(CLIENT_HEADER) client: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RunView> {
    const project = await findProject(this.db, ref, principal);
    const flows = await projectFlows(this.config, project);
    const started = await startRun(this.db, this.executor, {
      project,
      environment: body.environment,
      request: body,
      flows,
      trigger: client?.trim().toLowerCase() === 'mcp' ? 'mcp' : 'api',
      createdBy: principal.actor,
      commit: project.repo_commit,
    });
    // Runs started over HTTP have no trigger key, so one is always started.
    if (!started) throw new Error('The run was not stored.');
    const { run, finished } = started;
    if (!body.wait) {
      res.status(202);
      return runView(run, project.slug);
    }
    await finished;
    res.status(200);
    const done = await this.db.selectFrom('runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
    return runView(done, project.slug);
  }

  /** Newest first. Pass `next` from one page as `before` to get the next page. */
  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(ListRunsQuery, 'query string')) query: ListRunsQuery,
  ): Promise<{ runs: RunView[]; next: string | null }> {
    const project = await findProject(this.db, ref, principal);
    const limit = query.limit ?? 20;
    let q = this.db
      .selectFrom('runs')
      .selectAll()
      .where('project_id', '=', project.id)
      .orderBy('queued_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit);
    if (query.before !== undefined) {
      const before = query.before;
      q = q.where(sql<boolean>`(queued_at, id) < (select r.queued_at, r.id from runs r where r.id = ${before})`);
    }
    const rows = await q.execute();
    const last = rows.at(-1);
    return { runs: rows.map((r) => runView(r, project.slug)), next: rows.length === limit && last ? last.id : null };
  }
}

/** Reading one run (build plan slice 1.7). */
@Controller('runs')
export class RunsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly hub: RunEventHub,
    private readonly watcher: RunWatcher,
    @Inject(RUN_EXECUTOR) private readonly executor: RunExecutor,
    @Inject(ARTIFACT_STORE) private readonly artifacts: ArtifactStore | null,
  ) {}

  /**
   * Cancels a queued or running run (build plan slice 2.6). Answers 202 at once: the running step stops, the
   * remaining steps are skipped, cleanup (teardown) steps still run, and the run then ends `cancelled`.
   */
  @Post(':runId/cancel')
  @RequireAction('runs.cancel')
  @HttpCode(202)
  async cancel(@CurrentPrincipal() principal: Principal, @Param('runId') runId: string): Promise<RunView> {
    const { run, slug } = await this.find(principal, runId);
    if (run.finished_at !== null) {
      throw new ApiError(409, 'run_finished', `Run ${run.id} has already finished with status ${run.status}, so there is nothing to cancel.`);
    }
    const reached = await this.executor.cancel(run.id);
    if (!reached) {
      const fresh = await this.db.selectFrom('runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
      if (fresh.finished_at !== null) {
        throw new ApiError(409, 'run_finished', `Run ${run.id} has already finished with status ${fresh.status}, so there is nothing to cancel.`);
      }
      throw new ApiError(
        409,
        'run_not_reachable',
        `Run ${run.id} is not running in this API process, so it cannot be cancelled here. Send the request to the API instance that started it, or use CW_RUN_EXECUTOR=temporal so any instance can cancel any run.`,
      );
    }
    await writeAudit(this.db, principal, { action: 'run.cancel', targetType: 'run', targetId: run.id });
    const fresh = await this.db.selectFrom('runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
    return runView(fresh, slug);
  }

  /**
   * Server-sent events for one run (build plan slice 1.8): run:queued, run:started, step:start, step:end and
   * run:finished, then the stream ends. A run that already finished is replayed from the database with the same
   * ids, so `Last-Event-ID` resumes a stream either way.
   */
  @Get(':runId/events')
  async events(
    @CurrentPrincipal() principal: Principal,
    @Param('runId') runId: string,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const { run } = await this.find(principal, runId);
    const after = lastEventId !== undefined && /^\d+$/.test(lastEventId.trim()) ? Number(lastEventId) : -1;

    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders();
    res.write('retry: 2000\n\n');

    let lastSent = after;
    const send = (e: RunStreamEvent): void => {
      if (e.id <= lastSent || res.writableEnded) return;
      lastSent = e.id;
      res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
    };

    let stop = (): void => undefined;
    let keepAlive: NodeJS.Timeout | undefined;
    const end = (): void => {
      stop();
      if (keepAlive) clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    };
    res.on('close', end);

    const live = this.hub.subscribe(run.id, (e) => {
      send(e);
      if (e.type === 'run:finished') end();
    });
    if (live) {
      stop = live.stop;
      live.past.forEach(send);
      keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
      return;
    }

    // Not running in this process: send what the database has, and follow it until the run finishes
    // (Temporal workers or another API instance store each step and notify).
    let checking = false;
    let again = false;
    const check = async (): Promise<void> => {
      if (checking) {
        again = true;
        return;
      }
      checking = true;
      try {
        do {
          again = false;
          const fresh = await this.db.selectFrom('runs').selectAll().where('id', '=', run.id).executeTakeFirst();
          if (!fresh) return end();
          const steps = await this.db.selectFrom('run_steps').selectAll().where('run_id', '=', run.id).orderBy('position').execute();
          storedEvents(fresh, steps).forEach(send);
          if (fresh.finished_at !== null) return end();
        } while (again);
      } catch {
        end();
      } finally {
        checking = false;
      }
    };
    stop = this.watcher.watch(run.id, () => void check());
    keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    await check();
  }

  @Get(':runId')
  async get(@CurrentPrincipal() principal: Principal, @Param('runId') runId: string): Promise<RunDetail> {
    const { run, slug } = await this.find(principal, runId);
    const steps = await this.db.selectFrom('run_steps').selectAll().where('run_id', '=', run.id).orderBy('position').execute();
    // Evidence files get short-lived signed download links (slice 2.7).
    const views = await Promise.all(
      steps.map(async (s) => ({ ...stepView(s), evidence: (await withDownloadLinks(s.evidence, this.artifacts ?? undefined)) as unknown[] })),
    );
    const recorded = await this.db.selectFrom('run_recordings').selectAll().where('run_id', '=', run.id).orderBy('created_at').orderBy('id').execute();
    const recordings = await Promise.all(
      recorded.map(async (r) => ({
        file: r.flow_file,
        flowId: r.flow_id,
        row: r.row_number,
        rowLabel: r.row_label,
        evidence: (await withDownloadLinks(r.evidence, this.artifacts ?? undefined)) as unknown[],
      })),
    );
    return { ...runView(run, slug), steps: views, recordings, defects: await runDefects(this.db, run.id), testRail: await runTestRail(this.db, run.id), zephyr: await runZephyr(this.db, run.id), xray: await runXray(this.db, run.id), triage: await runTriage(this.db, run) };
  }

  @Get(':runId/junit')
  async junit(@CurrentPrincipal() principal: Principal, @Param('runId') runId: string, @Res({ passthrough: true }) res: Response): Promise<string> {
    const { run } = await this.find(principal, runId);
    if (run.junit_xml === null) {
      throw new ApiError(
        409,
        'report_not_ready',
        run.status === 'queued' || run.status === 'running'
          ? `Run ${run.id} is still ${run.status}. Download the JUnit report when it has finished.`
          : `Run ${run.id} ended with status ${run.status} and has no JUnit report. ${run.message ?? ''}`.trim(),
      );
    }
    // Set here, not with @Header, so error answers stay JSON.
    res.setHeader('content-type', 'application/xml; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="chainwright-run-${run.id}.xml"`);
    return run.junit_xml;
  }

  private async find(principal: Principal, runId: string): Promise<{ run: Run; slug: string }> {
    const notFound = new ApiError(404, 'run_not_found', `No run with id "${runId}" exists that you can access.`);
    if (!UUID.test(runId)) throw notFound;
    const row = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .selectAll('runs')
      .select('projects.slug')
      .where('runs.id', '=', runId)
      .executeTakeFirst();
    if (!row || !canAccessProject(principal, row.project_id)) throw notFound;
    const { slug, ...run } = row;
    return { run, slug };
  }
}
