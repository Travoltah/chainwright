/**
 * Xray results (build plan 15.3b, ADR 0055).
 *
 * - GET    /v1/projects/:projectId/xray  where the project's results go (Viewer).
 * - PUT    /v1/projects/:projectId/xray  links a Jira project in Xray (Admin): the API key and the project are checked
 *                                        with Xray before anything is saved.
 * - DELETE /v1/projects/:projectId/xray  unlinks it (Admin); test executions already sent stay in Xray.
 *
 * XrayReporter looks for finished runs of linked projects and queues one outbox entry per run with a result for each
 * test mapped to an Xray test: by the link's `cases` (flow file or id), or by the flow's `requirement: Xray:PAY-12`.
 * The Xray connector imports a test execution with those results, linking back to the run.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Param, Put, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { SECRET_NAME, type SecretProvider } from '@chainwright/engine';
import { isJiraSite } from '@chainwright/jira';
import { ISSUE_KEY, isXrayApiUrl, XRAY_API_URL, XrayClient, XrayError, type XrayDelivered, type XrayPayload, type XrayResult } from '@chainwright/xray';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import type { XrayLink } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { SECRET_PROVIDER } from '../runs/executor.js';
import { ZodPipe } from '../validation.js';
import { startedByOf } from './jira.js';
import { findProject } from './lookup.js';
import { linkedCase, mappedResults } from './mapped-results.js';

const TestKey = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .refine((s) => ISSUE_KEY.test(s), 'Xray tests are written as their Jira issue key, such as PAY-12');
const SecretName = (field: string, example: string) =>
  z.string().trim().regex(SECRET_NAME, `${field} is a secret name of lower-case letters, digits and underscores, such as ${example}`).optional();

/** Body of `PUT /v1/projects/:projectId/xray`. */
export const XrayBody = z.strictObject({
  /** The Jira project key of the Xray tests, such as PAY. */
  projectKey: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9_]{1,9}$/, 'projectKey is the Jira project key in capitals, such as PAY'),
  /** The secret in the API's secret store (CW_SECRETS_DIR) with the Xray API key's client id. Default xray_client_id. */
  clientIdSecret: SecretName('clientIdSecret', 'xray_client_id'),
  /** The secret with the API key's client secret. Default xray_client_secret. */
  clientSecretSecret: SecretName('clientSecretSecret', 'xray_client_secret'),
  /** Xray's API address; default the global one. Regional sites can use https://eu.xray.cloud.getxray.app/api/v2 and the like. */
  apiUrl: z
    .string()
    .trim()
    .transform((s) => s.replace(/\/+$/, ''))
    .refine((s) => isXrayApiUrl(s), `apiUrl is Xray's https:// API address, such as ${XRAY_API_URL}`)
    .optional(),
  /** The Jira site, such as https://acme.atlassian.net, so runs link to their test execution. */
  jiraSite: z
    .string()
    .trim()
    .transform((s) => s.replace(/\/+$/, ''))
    .refine((s) => isJiraSite(s), "jiraSite is the Jira site's https:// address, for example https://acme.atlassian.net")
    .optional(),
  /** Tests mapped to Xray tests: a flow file or flow id, and the test (PAY-12). Flows can also say `requirement: Xray:PAY-12`. */
  cases: z.record(z.string().trim().min(1).max(300), TestKey).refine((c) => Object.keys(c).length <= 2000, 'cases maps at most 2000 tests').optional(),
});
type XrayBody = z.infer<typeof XrayBody>;

/** A run's Xray test execution, as the run view shows it. */
export interface RunXray {
  /** `sending` while queued or retrying, `sent` once Xray has the results, `failed` when they were given up. */
  state: 'sending' | 'sent' | 'failed';
  executionKey: string | null;
  /** The test execution in Jira, when the link names the Jira site. */
  url: string | null;
  results: number;
  error: string | null;
}

export const xrayKey = (runId: string): string => `xray:${runId}`;

/**
 * The Xray test a `requirement:` names: only `Xray:PAY-12`. A bare PAY-12 is not taken, because it is as likely a
 * story the test covers (JIRA:PAY-412 style), and Xray refuses a whole import that names an issue that is not a test.
 */
export function requirementXrayTest(requirement: unknown): string | undefined {
  if (typeof requirement !== 'string') return undefined;
  const key = /^\s*xray\s*:\s*([A-Za-z][A-Za-z0-9_]*-\d+)\s*$/i.exec(requirement)?.[1]?.toUpperCase();
  return key && ISSUE_KEY.test(key) ? key : undefined;
}

/** The results of a finished run for the tests mapped to Xray tests, in run order. */
export function xrayResults(link: Pick<XrayLink, 'cases'>, summary: Record<string, unknown> | null, steps: Parameters<typeof mappedResults>[2]): XrayResult[] {
  return mappedResults((test, flowId, requirement) => linkedCase(link.cases, test, flowId) ?? requirementXrayTest(requirement), summary, steps).map(({ ref, ...r }) => ({ testKey: ref, ...r }));
}

/** A run's Xray test execution, from its outbox entry; null when nothing was sent for it. */
export async function runXray(db: Db, runId: string): Promise<RunXray | null> {
  const row = await db
    .selectFrom('connector_outbox')
    .select(['payload', 'status', 'result', 'last_error'])
    .where('connector', '=', 'xray')
    .where('idempotency_key', '=', xrayKey(runId))
    .executeTakeFirst();
  if (!row) return null;
  const result = (row.result ?? null) as Partial<XrayDelivered> | null;
  const state = row.status === 'delivered' ? 'sent' : row.status === 'dead' ? 'failed' : 'sending';
  return {
    state,
    executionKey: result?.executionKey ?? null,
    url: result?.url ?? null,
    results: ((row.payload as unknown as XrayPayload).results ?? []).length,
    error: state === 'sent' ? null : row.last_error,
  };
}

@Injectable()
export class XrayReporter implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('XrayReporter');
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
        .catch((err: unknown) => this.logger.warn(`Sending results to Xray failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** Queues the results of runs that finished since their project linked Xray, once per run. */
  async sendFinishedRuns(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select(['runs.id', 'runs.project_id', 'runs.environment_name', 'runs.trigger', 'runs.trigger_details', 'runs.created_by', 'runs.summary', 'runs.finished_at', 'projects.slug', 'projects.xray'])
      .where('runs.status', 'in', ['passed', 'failed', 'incomplete'])
      .where('runs.xray_at', 'is', null)
      .where('runs.finished_at', 'is not', null)
      .where('projects.xray', 'is not', null)
      .where(sql<boolean>`runs.finished_at >= (projects.xray->>'since')::timestamptz`)
      .orderBy('runs.finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      const link = r.xray as XrayLink;
      const steps = await this.db
        .selectFrom('run_steps')
        .select(['flow_file', 'flow_id', 'label', 'step_id', 'message', 'outputs', 'row_label', 'status'])
        .where('run_id', '=', r.id)
        .where('status', 'in', ['failed', 'error'])
        .orderBy('position')
        .execute();
      const results = xrayResults(link, r.summary, steps);
      if (results.length > 0) {
        const payload: XrayPayload = {
          target: { apiUrl: link.apiUrl, clientIdSecret: link.clientIdSecret, clientSecretSecret: link.clientSecretSecret, projectKey: link.projectKey, jiraSite: link.jiraSite },
          runId: r.id,
          project: r.slug,
          environment: r.environment_name,
          startedBy: startedByOf(r),
          finishedAt: (r.finished_at ?? new Date()).toISOString(),
          runUrl: this.config.studioUrl ? `${this.config.studioUrl}/projects/${encodeURIComponent(r.slug)}/runs/${r.id}` : null,
          results,
        };
        await this.outbox.enqueue({ connector: 'xray', operation: 'results', idempotencyKey: xrayKey(r.id), projectId: r.project_id, payload: payload as unknown as Record<string, unknown> });
      }
      await this.db.updateTable('runs').set({ xray_at: new Date() }).where('id', '=', r.id).execute();
    }
  }
}

@Controller('projects/:projectId/xray')
export class XrayController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
  ) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<XrayLink> {
    const project = await findProject(this.db, ref, principal);
    if (!project.xray) throw notLinked(project.slug);
    return project.xray;
  }

  @Put()
  @RequireAction('projects.update')
  async link(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(XrayBody)) body: XrayBody): Promise<XrayLink> {
    const project = await findProject(this.db, ref, principal);
    const clientIdSecret = body.clientIdSecret ?? 'xray_client_id';
    const clientSecretSecret = body.clientSecretSecret ?? 'xray_client_secret';
    const apiUrl = body.apiUrl ?? XRAY_API_URL;
    const found = await this.secrets.resolve([clientIdSecret, clientSecretSecret]);
    for (const [name, what] of [[clientIdSecret, 'client id'], [clientSecretSecret, 'client secret']] as const) {
      if (!found[name]) {
        throw new ApiError(409, 'xray_key_missing', `The secret "${name}" with the Xray API key's ${what} is not set. ${this.secrets.missingHint(name)} Create the API key in Jira: Apps, Xray, API Keys.`);
      }
    }
    try {
      await new XrayClient({ apiUrl, clientId: found[clientIdSecret]!, clientSecret: found[clientSecretSecret]! }).project(body.projectKey);
    } catch (err) {
      if (err instanceof XrayError) throw new ApiError(err.retry ? 502 : 409, err.code, err.message);
      throw new ApiError(502, 'xray_error', `Xray could not be checked: ${err instanceof Error ? err.message : String(err)}`);
    }
    const link: XrayLink = {
      apiUrl,
      clientIdSecret,
      clientSecretSecret,
      projectKey: body.projectKey,
      jiraSite: body.jiraSite ?? null,
      cases: body.cases ?? {},
      since: project.xray?.since ?? new Date().toISOString(),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ xray: JSON.stringify(link), updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, {
        action: 'project.xray.link',
        targetType: 'project',
        targetId: project.id,
        details: { project: project.slug, apiUrl, projectKey: link.projectKey, clientIdSecret, clientSecretSecret, cases: Object.keys(link.cases).length },
      });
    });
    return link;
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async unlink(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    if (!project.xray) throw notLinked(project.slug);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ xray: null, updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.xray.unlink', targetType: 'project', targetId: project.id, details: { project: project.slug } });
    });
  }
}

function notLinked(slug: string): ApiError {
  return new ApiError(404, 'no_xray', `Project "${slug}" is not linked to Xray, so runs send no results there. Link it with PUT /v1/projects/${slug}/xray.`);
}
