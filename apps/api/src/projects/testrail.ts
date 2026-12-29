/**
 * TestRail results (build plan 15.2, ADR 0053).
 *
 * - GET    /v1/projects/:projectId/testrail  where the project's results go (Viewer).
 * - PUT    /v1/projects/:projectId/testrail  links a TestRail project (Admin): the account, the project and the suite
 *                                            are checked with TestRail before anything is saved.
 * - DELETE /v1/projects/:projectId/testrail  unlinks it (Admin); test runs already sent stay in TestRail.
 *
 * TestRailReporter looks for finished runs of linked projects and queues one outbox entry per run with a result for
 * each test mapped to a case: by the link's `cases` (flow file or id), or by the flow's `requirement: TestRail:C12`.
 * The TestRail connector adds a test run with those cases, linking back to the run, and adds the results.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Param, Put, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { SECRET_NAME, type SecretProvider } from '@chainwright/engine';
import { caseIdOf, isTestRailSite, TestRailClient, TestRailError, type ResultsDelivered, type ResultsPayload, type TestRailResult } from '@chainwright/testrail';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import type { RunStep, TestRailLink } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { SECRET_PROVIDER } from '../runs/executor.js';
import { ZodPipe } from '../validation.js';
import { failingTests, startedByOf } from './jira.js';
import { findProject } from './lookup.js';

const CaseRef = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const id = caseIdOf(v);
  if (id === undefined) {
    ctx.addIssue({ code: 'custom', message: `"${v}" is not a TestRail case id. Write it as C12 or 12` });
    return z.NEVER;
  }
  return id;
});

/** Body of `PUT /v1/projects/:projectId/testrail`. */
export const TestRailBody = z.strictObject({
  /** The TestRail site, for example https://acme.testrail.io. */
  site: z
    .string()
    .trim()
    .transform((s) => s.replace(/\/+$/, ''))
    .refine((s) => isTestRailSite(s), "site is the TestRail site's https:// address, for example https://acme.testrail.io"),
  /** The TestRail account the API key belongs to. */
  email: z.string().trim().email("email is the TestRail account's email address").max(200),
  /** The secret in the API's secret store (CW_SECRETS_DIR) that holds the account's API key. Default testrail_api_key. */
  keySecret: z.string().trim().regex(SECRET_NAME, 'keySecret is a secret name of lower-case letters, digits and underscores, such as testrail_api_key').optional(),
  /** The TestRail project's id: the number in its address (index.php?/projects/overview/<id>). */
  projectId: z.number().int().positive('projectId is the TestRail project id, a whole number such as 3'),
  /** The suite of the cases, for a project that keeps several suites (S4 is 4). */
  suiteId: z.number().int().positive('suiteId is a TestRail suite id, a whole number such as 4').optional(),
  /** Tests mapped to cases: a flow file or flow id, and the case (C12 or 12). Flows can also say `requirement: TestRail:C12`. */
  cases: z.record(z.string().trim().min(1).max(300), CaseRef).refine((c) => Object.keys(c).length <= 2000, 'cases maps at most 2000 tests').optional(),
});
type TestRailBody = z.infer<typeof TestRailBody>;

/** A run's TestRail test run, as the run view shows it. */
export interface RunTestRail {
  /** `sending` while queued or retrying, `sent` once TestRail has the results, `failed` when they were given up. */
  state: 'sending' | 'sent' | 'failed';
  testRunId: number | null;
  url: string | null;
  /** How many results were sent. */
  results: number;
  /** Why it is not sent yet, or why it was given up. */
  error: string | null;
}

export const testRailKey = (runId: string): string => `testrail:${runId}`;

/** The case a `requirement:` names: `TestRail:C12` (or `C12`); undefined for anything else, such as JIRA:PAY-412. */
export function requirementCase(requirement: unknown): number | undefined {
  if (typeof requirement !== 'string') return undefined;
  const m = /^\s*(?:testrail\s*:\s*)?(C\d+)\s*$/i.exec(requirement);
  return m?.[1] ? caseIdOf(m[1]) : undefined;
}

interface SummaryFlow {
  file?: string | null;
  flowId?: string;
  flowName?: string;
  requirement?: string;
  status?: string;
  durationMs?: number;
  rows?: { status?: string }[];
}

/** The results of a finished run for the tests mapped to cases, in run order. */
export function runResults(
  link: Pick<TestRailLink, 'cases'>,
  summary: Record<string, unknown> | null,
  steps: Pick<RunStep, 'flow_file' | 'flow_id' | 'label' | 'step_id' | 'message' | 'outputs' | 'row_label' | 'status'>[],
): TestRailResult[] {
  const flows = ((summary ?? {}) as { flows?: SummaryFlow[] }).flows ?? [];
  const failures = new Map(failingTests(steps, summary).map((f) => [f.test, f]));
  const out: TestRailResult[] = [];
  for (const f of flows) {
    const test = f.file ?? f.flowId ?? '';
    const caseId = link.cases[test] ?? (f.flowId ? link.cases[f.flowId] : undefined) ?? requirementCase(f.requirement);
    if (caseId === undefined) continue;
    const status = f.status === 'passed' ? 'passed' : f.status === 'incomplete' ? 'incomplete' : 'failed';
    const failure = status === 'failed' ? (failures.get(test) ?? (f.flowId ? failures.get(f.flowId) : undefined)) : undefined;
    out.push({
      caseId,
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

/** A run's TestRail test run, from its outbox entry; null when nothing was sent for it. */
export async function runTestRail(db: Db, runId: string): Promise<RunTestRail | null> {
  const row = await db
    .selectFrom('connector_outbox')
    .select(['payload', 'status', 'result', 'last_error'])
    .where('connector', '=', 'testrail')
    .where('idempotency_key', '=', testRailKey(runId))
    .executeTakeFirst();
  if (!row) return null;
  const result = (row.result ?? null) as Partial<ResultsDelivered> | null;
  const state = row.status === 'delivered' ? 'sent' : row.status === 'dead' ? 'failed' : 'sending';
  return {
    state,
    testRunId: result?.testRunId ?? null,
    url: result?.url ?? null,
    results: ((row.payload as unknown as ResultsPayload).results ?? []).length,
    error: state === 'sent' ? null : row.last_error,
  };
}

@Injectable()
export class TestRailReporter implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('TestRailReporter');
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(ConnectorOutbox) private readonly outbox: ConnectorOutbox,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.sweeping ??= this.sendFinishedRuns()
        .catch((err: unknown) => this.logger.warn(`Sending results to TestRail failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** Queues the results of runs that finished since their project linked TestRail, once per run. */
  async sendFinishedRuns(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select(['runs.id', 'runs.project_id', 'runs.environment_name', 'runs.trigger', 'runs.trigger_details', 'runs.created_by', 'runs.summary', 'runs.finished_at', 'projects.slug', 'projects.testrail'])
      // Runs that ran their tests; a run that could not start or was cancelled has no results to send.
      .where('runs.status', 'in', ['passed', 'failed', 'incomplete'])
      .where('runs.testrail_at', 'is', null)
      .where('runs.finished_at', 'is not', null)
      .where('projects.testrail', 'is not', null)
      .where(sql<boolean>`runs.finished_at >= (projects.testrail->>'since')::timestamptz`)
      .orderBy('runs.finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      const link = r.testrail as TestRailLink;
      const steps = await this.db
        .selectFrom('run_steps')
        .select(['flow_file', 'flow_id', 'label', 'step_id', 'message', 'outputs', 'row_label', 'status'])
        .where('run_id', '=', r.id)
        .where('status', 'in', ['failed', 'error'])
        .orderBy('position')
        .execute();
      const results = runResults(link, r.summary, steps);
      if (results.length > 0) {
        const payload: ResultsPayload = {
          target: { site: link.site, email: link.email, keySecret: link.keySecret, projectId: link.projectId, suiteId: link.suiteId },
          runId: r.id,
          project: r.slug,
          environment: r.environment_name,
          startedBy: startedByOf(r),
          finishedAt: (r.finished_at ?? new Date()).toISOString(),
          runUrl: this.config.studioUrl ? `${this.config.studioUrl}/projects/${encodeURIComponent(r.slug)}/runs/${r.id}` : null,
          results,
        };
        await this.outbox.enqueue({ connector: 'testrail', operation: 'results', idempotencyKey: testRailKey(r.id), projectId: r.project_id, payload: payload as unknown as Record<string, unknown> });
      }
      await this.db.updateTable('runs').set({ testrail_at: new Date() }).where('id', '=', r.id).execute();
    }
  }
}

/** A TestRail failure as the API answers it when linking. */
function apiErrorFrom(err: unknown): ApiError {
  if (err instanceof TestRailError) return new ApiError(err.retry ? 502 : 409, err.code, err.message);
  return new ApiError(502, 'testrail_error', `TestRail could not be checked: ${err instanceof Error ? err.message : String(err)}`);
}

@Controller('projects/:projectId/testrail')
export class TestRailController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
  ) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<TestRailLink> {
    const project = await findProject(this.db, ref, principal);
    if (!project.testrail) throw notLinked(project.slug);
    return project.testrail;
  }

  @Put()
  @RequireAction('projects.update')
  async link(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(TestRailBody)) body: TestRailBody): Promise<TestRailLink> {
    const project = await findProject(this.db, ref, principal);
    const keySecret = body.keySecret ?? 'testrail_api_key';
    const key = (await this.secrets.resolve([keySecret]))[keySecret];
    if (!key) {
      throw new ApiError(409, 'testrail_key_missing', `The secret "${keySecret}" with the TestRail API key is not set. ${this.secrets.missingHint(keySecret)} Create the key in TestRail under My Settings, API Keys.`);
    }
    try {
      const client = new TestRailClient({ site: body.site, email: body.email, key });
      await client.user(body.email);
      const found = await client.project(body.projectId);
      if (body.suiteId !== undefined) {
        const suite = await client.suite(body.suiteId);
        if (suite.projectId !== body.projectId) {
          throw new ApiError(409, 'testrail_suite', `Suite ${body.suiteId} belongs to another TestRail project, not ${found.name}. Use a suite of project ${body.projectId}.`);
        }
      } else if (found.multipleSuites) {
        throw new ApiError(409, 'testrail_suite', `TestRail project ${found.name} keeps its cases in several suites. Say which with suiteId (S4 is 4).`);
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw apiErrorFrom(err);
    }
    const link: TestRailLink = {
      site: body.site,
      email: body.email,
      keySecret,
      projectId: body.projectId,
      suiteId: body.suiteId ?? null,
      cases: body.cases ?? {},
      since: project.testrail?.since ?? new Date().toISOString(),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ testrail: JSON.stringify(link), updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, {
        action: 'project.testrail.link',
        targetType: 'project',
        targetId: project.id,
        details: { project: project.slug, site: link.site, projectId: link.projectId, suiteId: link.suiteId, keySecret, cases: Object.keys(link.cases).length },
      });
    });
    return link;
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async unlink(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    if (!project.testrail) throw notLinked(project.slug);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ testrail: null, updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.testrail.unlink', targetType: 'project', targetId: project.id, details: { project: project.slug } });
    });
  }
}

function notLinked(slug: string): ApiError {
  return new ApiError(404, 'no_testrail', `Project "${slug}" is not linked to TestRail, so runs send no results there. Link it with PUT /v1/projects/${slug}/testrail.`);
}
