/**
 * Jira defects (build plan slice 5.5, ADR 0033).
 *
 * - GET    /v1/projects/:projectId/jira  where the project's defects go (Viewer).
 * - PUT    /v1/projects/:projectId/jira  links a Jira project (Admin): the account, the project and the issue type are
 *                                        checked with Jira before anything is saved.
 * - DELETE /v1/projects/:projectId/jira  unlinks it (Admin); issues already filed stay in Jira.
 *
 * DefectReporter looks for failed runs of linked projects and queues one defect per failing test in the connector
 * outbox; the Jira connector files it as an issue or comments on the open issue for that test. It waits for the
 * run's triage (build plan 12.5c) so each issue says what the failure most likely is, but no longer than
 * TRIAGE_WAIT_MS, so a slow model does not hold up the issue.
 */
import { createHash } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Param, Put, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { SECRET_NAME, type SecretProvider } from '@chainwright/engine';
import { defectFingerprint, JiraClient, JiraError, isJiraSite, type DefectPayload, type DefectReport, type DefectResult, type DefectTriage } from '@chainwright/jira';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import type { JiraLink, RunStep } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { SECRET_PROVIDER } from '../runs/executor.js';
import { pullRequestRun } from '../runs/runs.controller.js';
import { ZodPipe } from '../validation.js';
import { findProject } from './lookup.js';

/** Body of `PUT /v1/projects/:projectId/jira`. */
export const JiraBody = z.strictObject({
  /** The Jira Cloud site, for example https://acme.atlassian.net. */
  site: z
    .string()
    .trim()
    .transform((s) => s.replace(/\/+$/, ''))
    .refine((s) => isJiraSite(s), 'site is the Jira site\'s https:// address, for example https://acme.atlassian.net'),
  /** The project key: the letters before the issue numbers, such as PAY in PAY-12. */
  projectKey: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9_]{1,9}$/, 'projectKey is the Jira project key in capitals, such as PAY'),
  /** Default Bug. */
  issueType: z.string().trim().min(1).max(60).optional(),
  /** The Atlassian account the API token belongs to. */
  email: z.string().trim().email('email is the Jira account\'s email address').max(200),
  /** The secret in the API's secret store (CW_SECRETS_DIR) that holds the account's API token. Default jira_api_token. */
  tokenSecret: z.string().trim().regex(SECRET_NAME, 'tokenSecret is a secret name of lower-case letters, digits and underscores, such as jira_api_token').optional(),
  /** Extra labels on every issue. */
  labels: z.array(z.string().trim().regex(/^[^\s]{1,50}$/, 'labels have no spaces, such as regression')).max(10).optional(),
});
type JiraBody = z.infer<typeof JiraBody>;

export type JiraView = JiraLink;

/** How long a failed run's defects wait for its triage before they are filed without it. */
export const TRIAGE_WAIT_MS = 60_000;

/** One defect a run filed (or is filing) for a failing test. */
export interface RunDefect {
  test: string;
  /** `filing` while queued or retrying, `filed` once Jira has it, `failed` when it was given up. */
  state: 'filing' | 'filed' | 'failed';
  issueKey: string | null;
  url: string | null;
  /** True when the test already had an open issue, so this failure was added to it as a comment. */
  commented: boolean;
  /** Why it is not filed yet, or why it was given up. */
  error: string | null;
}

/** The outbox key of one failing test of one run. Long file names are shortened with a hash to fit the key. */
export function defectKey(runId: string, test: string): string {
  const key = `defect:${runId}:${test}`;
  return key.length <= 200 ? key : `defect:${runId}:${createHash('sha256').update(test).digest('hex')}`;
}

/** The defects of a run, from its outbox entries. */
export async function runDefects(db: Db, runId: string): Promise<RunDefect[]> {
  const rows = await db
    .selectFrom('connector_outbox')
    .select(['payload', 'status', 'result', 'last_error'])
    .where('connector', '=', 'jira')
    .where('operation', '=', 'defect')
    .where('idempotency_key', 'like', `defect:${runId}:%`)
    .orderBy('created_at')
    .execute();
  return rows.map((r) => {
    const result = (r.result ?? null) as Partial<DefectResult> | null;
    const state = r.status === 'delivered' ? 'filed' : r.status === 'dead' ? 'failed' : 'filing';
    return {
      test: ((r.payload as unknown as DefectPayload).report?.test as string | undefined) ?? '',
      state,
      issueKey: result?.issueKey ?? null,
      url: result?.url ?? null,
      commented: result?.action === 'commented',
      error: state === 'filed' ? null : r.last_error,
    };
  });
}

/** How a run started, in words: `A schedule`, `Pull request #12 by amina (<link>)`, or who started it. */
export function startedByOf(r: { trigger: string; trigger_details: Record<string, unknown> | null; created_by: string }): string {
  const pr = pullRequestRun(r.trigger, r.trigger_details);
  return r.trigger === 'schedule' ? 'A schedule' : pr ? `Pull request #${pr.number}${pr.author ? ` by ${pr.author}` : ''} (${pr.url})` : r.created_by.replace(/^user:/, '');
}

const str = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v) ?? String(v));

/** The defects of one failed run: one per failing test (its first failing step), and one per file that could not run. */
export function failingTests(
  steps: Pick<RunStep, 'flow_file' | 'flow_id' | 'label' | 'step_id' | 'message' | 'outputs' | 'row_label' | 'status'>[],
  summary: Record<string, unknown> | null,
): Omit<DefectReport, 'runId' | 'project' | 'environment' | 'startedBy' | 'runUrl' | 'reportUrl' | 'finishedAt'>[] {
  const flows = ((summary ?? {}) as { flows?: { file?: string | null; flowId?: string; flowName?: string }[] }).flows ?? [];
  const names = new Map<string, string>();
  for (const f of flows) if (f.flowName) names.set(f.file ?? f.flowId ?? '', f.flowName);
  const out = new Map<string, ReturnType<typeof failingTests>[number]>();
  for (const s of steps) {
    if (s.status !== 'failed' && s.status !== 'error') continue;
    const test = s.flow_file ?? s.flow_id;
    if (out.has(test)) continue;
    const assertions = ((s.outputs as { assertions?: { path: string; expected: unknown; actual: unknown; pass: boolean; message: string }[] }).assertions ?? []).filter((a) => !a.pass);
    out.set(test, {
      test,
      flowName: names.get(test) ?? names.get(s.flow_id) ?? s.flow_id,
      step: s.label ?? s.step_id,
      row: s.row_label,
      cause: s.message ?? assertions[0]?.message ?? (s.status === 'error' ? 'The step could not run.' : 'A check failed.'),
      checks: assertions.slice(0, 10).map((a) => ({ what: a.path, expected: str(a.expected), actual: str(a.actual) })),
    });
  }
  const problems = ((summary ?? {}) as { problems?: { file?: string; message?: string }[] }).problems ?? [];
  for (const p of problems) {
    if (!p.file || out.has(p.file)) continue;
    out.set(p.file, { test: p.file, flowName: p.file, step: null, row: null, cause: p.message ?? 'The file could not run.', checks: [] });
  }
  return [...out.values()];
}

@Injectable()
export class DefectReporter implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('DefectReporter');
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(ConnectorOutbox) private readonly outbox: ConnectorOutbox,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.sweeping ??= this.fileFailedRuns()
        .catch((err: unknown) => this.logger.warn(`Filing Jira defects failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** Queues the defects of failed runs that finished since their project linked Jira, once per run. */
  async fileFailedRuns(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select(['runs.id', 'runs.project_id', 'runs.environment_name', 'runs.trigger', 'runs.trigger_details', 'runs.created_by', 'runs.summary', 'runs.finished_at', 'projects.slug', 'projects.jira'])
      .where('runs.status', '=', 'failed')
      .where('runs.defects_at', 'is', null)
      .where('runs.finished_at', 'is not', null)
      .where('projects.jira', 'is not', null)
      .where(sql<boolean>`runs.finished_at >= (projects.jira->>'since')::timestamptz`)
      // Triaged, or waited long enough for it.
      .where((eb) => eb.or([eb('runs.triaged_at', 'is not', null), eb('runs.finished_at', '<', new Date(Date.now() - TRIAGE_WAIT_MS))]))
      .orderBy('runs.finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      const jira = r.jira as JiraLink;
      const steps = await this.db
        .selectFrom('run_steps')
        .select(['flow_file', 'flow_id', 'label', 'step_id', 'message', 'outputs', 'row_label', 'status'])
        .where('run_id', '=', r.id)
        .orderBy('position')
        .execute();
      const triaged = await this.db.selectFrom('run_triage').select(['test', 'category', 'confidence', 'summary', 'next_step', 'source']).where('run_id', '=', r.id).execute();
      const triageOf = new Map<string, DefectTriage>();
      for (const t of triaged) {
        if (t.category) triageOf.set(t.test, { category: t.category, confidence: t.confidence, summary: t.summary, nextStep: t.next_step, source: t.source });
      }
      const startedBy = startedByOf(r);
      for (const t of failingTests(steps, r.summary)) {
        const report: DefectReport = {
          ...t,
          runId: r.id,
          project: r.slug,
          environment: r.environment_name,
          startedBy,
          runUrl: this.config.studioUrl ? `${this.config.studioUrl}/projects/${encodeURIComponent(r.slug)}/runs/${r.id}` : null,
          reportUrl: null,
          finishedAt: (r.finished_at ?? new Date()).toISOString(),
          triage: triageOf.get(t.test) ?? null,
        };
        const payload: DefectPayload = {
          target: { site: jira.site, projectKey: jira.projectKey, issueType: jira.issueType, email: jira.email, tokenSecret: jira.tokenSecret, labels: jira.labels },
          fingerprint: defectFingerprint(r.project_id, t.test),
          report,
        };
        await this.outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: defectKey(r.id, t.test), projectId: r.project_id, payload: payload as unknown as Record<string, unknown> });
      }
      await this.db.updateTable('runs').set({ defects_at: new Date() }).where('id', '=', r.id).execute();
    }
  }
}

/** A Jira failure as the API answers it when linking. */
function apiErrorFrom(err: unknown): ApiError {
  if (err instanceof JiraError) return new ApiError(err.retry ? 502 : 409, err.code, err.message);
  return new ApiError(502, 'jira_error', `Jira could not be checked: ${err instanceof Error ? err.message : String(err)}`);
}

@Controller('projects/:projectId/jira')
export class JiraController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
  ) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<JiraView> {
    const project = await findProject(this.db, ref, principal);
    if (!project.jira) throw notLinked(project.slug);
    return project.jira;
  }

  @Put()
  @RequireAction('projects.update')
  async link(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(JiraBody)) body: JiraBody): Promise<JiraView> {
    const project = await findProject(this.db, ref, principal);
    const tokenSecret = body.tokenSecret ?? 'jira_api_token';
    const issueType = body.issueType ?? 'Bug';
    const token = (await this.secrets.resolve([tokenSecret]))[tokenSecret];
    if (!token) {
      throw new ApiError(409, 'jira_token_missing', `The secret "${tokenSecret}" with the Jira API token is not set. ${this.secrets.missingHint(tokenSecret)} Create the token at id.atlassian.com (Security, API tokens).`);
    }
    try {
      const client = new JiraClient({ site: body.site, email: body.email, token });
      await client.myself();
      const found = await client.project(body.projectKey);
      if (!found.issueTypes.includes(issueType)) {
        throw new ApiError(409, 'jira_issue_type', `Jira project ${body.projectKey} has no issue type "${issueType}". Choose one of: ${found.issueTypes.join(', ')}.`);
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw apiErrorFrom(err);
    }
    const link: JiraLink = { site: body.site, projectKey: body.projectKey, issueType, email: body.email, tokenSecret, labels: body.labels ?? [], since: project.jira?.since ?? new Date().toISOString() };
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ jira: JSON.stringify(link), updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.jira.link', targetType: 'project', targetId: project.id, details: { project: project.slug, site: link.site, projectKey: link.projectKey, issueType, tokenSecret } });
    });
    return link;
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async unlink(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    if (!project.jira) throw notLinked(project.slug);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ jira: null, updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.jira.unlink', targetType: 'project', targetId: project.id, details: { project: project.slug } });
    });
  }
}

function notLinked(slug: string): ApiError {
  return new ApiError(404, 'no_jira', `Project "${slug}" is not linked to Jira, so failed runs file no issues. Link it with PUT /v1/projects/${slug}/jira.`);
}
