/**
 * Zephyr Scale results (build plan 15.3, ADR 0054).
 *
 * - GET    /v1/projects/:projectId/zephyr  where the project's results go (Viewer).
 * - PUT    /v1/projects/:projectId/zephyr  links a Jira project in Zephyr Scale (Admin): the token and the project are
 *                                          checked with Zephyr Scale before anything is saved.
 * - DELETE /v1/projects/:projectId/zephyr  unlinks it (Admin); test cycles already sent stay in Zephyr Scale.
 *
 * ZephyrReporter looks for finished runs of linked projects and queues one outbox entry per run with an execution for
 * each test mapped to a test case: by the link's `cases` (flow file or id), or by the flow's `requirement:
 * Zephyr:PAY-T12`. The Zephyr Scale connector adds a test cycle, linking back to the run, and adds the executions.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Param, Put, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { SECRET_NAME, type SecretProvider } from '@chainwright/engine';
import { isJiraSite } from '@chainwright/jira';
import { isZephyrApiUrl, TEST_CASE_KEY, ZEPHYR_API_URL, ZephyrClient, ZephyrError, type ZephyrDelivered, type ZephyrPayload, type ZephyrResult } from '@chainwright/zephyr';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import type { ZephyrLink } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { SECRET_PROVIDER } from '../runs/executor.js';
import { ZodPipe } from '../validation.js';
import { startedByOf } from './jira.js';
import { findProject } from './lookup.js';
import { linkedCase, mappedResults } from './mapped-results.js';

const CaseKey = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .refine((s) => TEST_CASE_KEY.test(s), 'test cases are written as the project key, -T and a number, such as PAY-T12');

/** Body of `PUT /v1/projects/:projectId/zephyr`. */
export const ZephyrBody = z.strictObject({
  /** The Jira project key Zephyr Scale is on, such as PAY. */
  projectKey: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9_]{1,9}$/, 'projectKey is the Jira project key in capitals, such as PAY'),
  /** The secret in the API's secret store (CW_SECRETS_DIR) that holds the Zephyr Scale API access token. Default zephyr_api_token. */
  tokenSecret: z.string().trim().regex(SECRET_NAME, 'tokenSecret is a secret name of lower-case letters, digits and underscores, such as zephyr_api_token').optional(),
  /** Zephyr Scale's API address; default the US region's. EU sites use https://eu.api.zephyrscale.smartbear.com/v2. */
  apiUrl: z
    .string()
    .trim()
    .transform((s) => s.replace(/\/+$/, ''))
    .refine((s) => isZephyrApiUrl(s), `apiUrl is Zephyr Scale's https:// API address, such as ${ZEPHYR_API_URL}`)
    .optional(),
  /** The Jira site, such as https://acme.atlassian.net, so runs link to their test cycle. */
  jiraSite: z
    .string()
    .trim()
    .transform((s) => s.replace(/\/+$/, ''))
    .refine((s) => isJiraSite(s), "jiraSite is the Jira site's https:// address, for example https://acme.atlassian.net")
    .optional(),
  /** Tests mapped to test cases: a flow file or flow id, and the case (PAY-T12). Flows can also say `requirement: Zephyr:PAY-T12`. */
  cases: z.record(z.string().trim().min(1).max(300), CaseKey).refine((c) => Object.keys(c).length <= 2000, 'cases maps at most 2000 tests').optional(),
});
type ZephyrBody = z.infer<typeof ZephyrBody>;

/** A run's Zephyr Scale test cycle, as the run view shows it. */
export interface RunZephyr {
  /** `sending` while queued or retrying, `sent` once Zephyr Scale has the results, `failed` when they were given up. */
  state: 'sending' | 'sent' | 'failed';
  cycleKey: string | null;
  /** The cycle in Jira, when the link names the Jira site. */
  url: string | null;
  results: number;
  error: string | null;
}

export const zephyrKey = (runId: string): string => `zephyr:${runId}`;

/** The test case a `requirement:` names: `Zephyr:PAY-T12` (or `PAY-T12`); undefined for anything else, such as JIRA:PAY-412. */
export function requirementTestCase(requirement: unknown): string | undefined {
  if (typeof requirement !== 'string') return undefined;
  const key = /^\s*(?:zephyr\s*:\s*)?([A-Za-z][A-Za-z0-9_]*-T\d+)\s*$/i.exec(requirement)?.[1]?.toUpperCase();
  return key && TEST_CASE_KEY.test(key) ? key : undefined;
}

/** The results of a finished run for the tests mapped to test cases, in run order. */
export function zephyrResults(link: Pick<ZephyrLink, 'cases'>, summary: Record<string, unknown> | null, steps: Parameters<typeof mappedResults>[2]): ZephyrResult[] {
  return mappedResults((test, flowId, requirement) => linkedCase(link.cases, test, flowId) ?? requirementTestCase(requirement), summary, steps).map(({ ref, ...r }) => ({ caseKey: ref, ...r }));
}

/** A run's Zephyr Scale test cycle, from its outbox entry; null when nothing was sent for it. */
export async function runZephyr(db: Db, runId: string): Promise<RunZephyr | null> {
  const row = await db
    .selectFrom('connector_outbox')
    .select(['payload', 'status', 'result', 'last_error'])
    .where('connector', '=', 'zephyr')
    .where('idempotency_key', '=', zephyrKey(runId))
    .executeTakeFirst();
  if (!row) return null;
  const result = (row.result ?? null) as Partial<ZephyrDelivered> | null;
  const state = row.status === 'delivered' ? 'sent' : row.status === 'dead' ? 'failed' : 'sending';
  return {
    state,
    cycleKey: result?.cycleKey ?? null,
    url: result?.url ?? null,
    results: ((row.payload as unknown as ZephyrPayload).results ?? []).length,
    error: state === 'sent' ? null : row.last_error,
  };
}

@Injectable()
export class ZephyrReporter implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ZephyrReporter');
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
        .catch((err: unknown) => this.logger.warn(`Sending results to Zephyr Scale failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** Queues the results of runs that finished since their project linked Zephyr Scale, once per run. */
  async sendFinishedRuns(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select(['runs.id', 'runs.project_id', 'runs.environment_name', 'runs.trigger', 'runs.trigger_details', 'runs.created_by', 'runs.summary', 'runs.finished_at', 'projects.slug', 'projects.zephyr'])
      .where('runs.status', 'in', ['passed', 'failed', 'incomplete'])
      .where('runs.zephyr_at', 'is', null)
      .where('runs.finished_at', 'is not', null)
      .where('projects.zephyr', 'is not', null)
      .where(sql<boolean>`runs.finished_at >= (projects.zephyr->>'since')::timestamptz`)
      .orderBy('runs.finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      const link = r.zephyr as ZephyrLink;
      const steps = await this.db
        .selectFrom('run_steps')
        .select(['flow_file', 'flow_id', 'label', 'step_id', 'message', 'outputs', 'row_label', 'status'])
        .where('run_id', '=', r.id)
        .where('status', 'in', ['failed', 'error'])
        .orderBy('position')
        .execute();
      const results = zephyrResults(link, r.summary, steps);
      if (results.length > 0) {
        const payload: ZephyrPayload = {
          target: { apiUrl: link.apiUrl, tokenSecret: link.tokenSecret, projectKey: link.projectKey, jiraSite: link.jiraSite },
          runId: r.id,
          project: r.slug,
          environment: r.environment_name,
          startedBy: startedByOf(r),
          finishedAt: (r.finished_at ?? new Date()).toISOString(),
          runUrl: this.config.studioUrl ? `${this.config.studioUrl}/projects/${encodeURIComponent(r.slug)}/runs/${r.id}` : null,
          results,
        };
        await this.outbox.enqueue({ connector: 'zephyr', operation: 'results', idempotencyKey: zephyrKey(r.id), projectId: r.project_id, payload: payload as unknown as Record<string, unknown> });
      }
      await this.db.updateTable('runs').set({ zephyr_at: new Date() }).where('id', '=', r.id).execute();
    }
  }
}

@Controller('projects/:projectId/zephyr')
export class ZephyrController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
  ) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<ZephyrLink> {
    const project = await findProject(this.db, ref, principal);
    if (!project.zephyr) throw notLinked(project.slug);
    return project.zephyr;
  }

  @Put()
  @RequireAction('projects.update')
  async link(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(ZephyrBody)) body: ZephyrBody): Promise<ZephyrLink> {
    const project = await findProject(this.db, ref, principal);
    const tokenSecret = body.tokenSecret ?? 'zephyr_api_token';
    const apiUrl = body.apiUrl ?? ZEPHYR_API_URL;
    const token = (await this.secrets.resolve([tokenSecret]))[tokenSecret];
    if (!token) {
      throw new ApiError(409, 'zephyr_token_missing', `The secret "${tokenSecret}" with the Zephyr Scale API access token is not set. ${this.secrets.missingHint(tokenSecret)} Create the token in Jira: your profile picture, Zephyr API keys.`);
    }
    try {
      await new ZephyrClient({ apiUrl, token }).project(body.projectKey);
    } catch (err) {
      if (err instanceof ZephyrError) throw new ApiError(err.retry ? 502 : 409, err.code, err.message);
      throw new ApiError(502, 'zephyr_error', `Zephyr Scale could not be checked: ${err instanceof Error ? err.message : String(err)}`);
    }
    const link: ZephyrLink = {
      apiUrl,
      tokenSecret,
      projectKey: body.projectKey,
      jiraSite: body.jiraSite ?? null,
      cases: body.cases ?? {},
      since: project.zephyr?.since ?? new Date().toISOString(),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ zephyr: JSON.stringify(link), updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, {
        action: 'project.zephyr.link',
        targetType: 'project',
        targetId: project.id,
        details: { project: project.slug, apiUrl, projectKey: link.projectKey, tokenSecret, cases: Object.keys(link.cases).length },
      });
    });
    return link;
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async unlink(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    if (!project.zephyr) throw notLinked(project.slug);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ zephyr: null, updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.zephyr.unlink', targetType: 'project', targetId: project.id, details: { project: project.slug } });
    });
  }
}

function notLinked(slug: string): ApiError {
  return new ApiError(404, 'no_zephyr', `Project "${slug}" is not linked to Zephyr Scale, so runs send no results there. Link it with PUT /v1/projects/${slug}/zephyr.`);
}
