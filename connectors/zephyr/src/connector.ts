import { defineConnector, PermanentDeliveryError, type Connector, type ConnectorContext } from '@chainwright/connector-sdk';
import { ZephyrClient, ZephyrError } from './client.js';

/** Where a project's results go (ADR 0054). Never a secret value: `tokenSecret` names the secret that holds the token. */
export interface ZephyrTarget {
  apiUrl: string;
  /** The name of the secret with the API access token, in the API's secret store. */
  tokenSecret: string;
  projectKey: string;
  /** The Jira site, such as https://acme.atlassian.net, for links to the test cycle; null when not given. */
  jiraSite: string | null;
}

/** One test's result in a run, mapped to its Zephyr Scale test case. */
export interface ZephyrResult {
  /** The test case, such as PAY-T12. */
  caseKey: string;
  /** The test's file, or its flow id when it has no file. */
  test: string;
  flowName: string;
  status: 'passed' | 'failed' | 'incomplete';
  durationMs: number;
  step: string | null;
  cause: string | null;
  rows: { passed: number; total: number } | null;
}

/** What the `results` sink delivers: one Chainwright run's results as one Zephyr Scale test cycle. */
export interface ZephyrPayload {
  target: ZephyrTarget;
  runId: string;
  project: string;
  environment: string | null;
  startedBy: string;
  finishedAt: string;
  /** The run in the studio; null when CW_STUDIO_URL is not set. */
  runUrl: string | null;
  results: ZephyrResult[];
}

/** What a delivered entry returns, kept with its outbox entry. */
export interface ZephyrDelivered {
  cycleKey: string;
  /** The test cycle in Jira, when the link names the Jira site; otherwise null. */
  url: string | null;
  results: number;
}

/** The marker that says which outbox entry added a test cycle, so a repeated delivery finds it instead of adding another. */
export const marker = (idempotencyKey: string): string => `chainwright:${idempotencyKey}`;

/** Zephyr Scale's default status for a test's result. */
export function statusNameOf(status: ZephyrResult['status']): string {
  return status === 'passed' ? 'Pass' : status === 'failed' ? 'Fail' : 'Not Executed';
}

/** Text for Zephyr Scale's rich text fields, which take HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const attr = (text: string): string => escapeHtml(text).replace(/"/g, '&quot;');

const back = (p: ZephyrPayload): string =>
  p.runUrl ? `<a href="${attr(p.runUrl)}">Open the run in Chainwright</a>` : escapeHtml(`Run ${p.runId} in Chainwright project ${p.project}.`);

/** The test cycle in Jira: the Zephyr Scale page of the project, opened at the cycle. */
export function cycleUrl(t: ZephyrTarget, cycleKey: string): string | null {
  if (!t.jiraSite) return null;
  return `${t.jiraSite.replace(/\/+$/, '')}/projects/${encodeURIComponent(t.projectKey)}?selectedItem=com.atlassian.plugins.atlassian-connect-plugin:com.kanoah.test-manager__main-project-page#!/testCycle/${encodeURIComponent(cycleKey)}`;
}

/** The test cycle's name: `Chainwright: payments on staging, 2026-12-29 09:00 UTC`. */
export function cycleName(p: ZephyrPayload): string {
  return `Chainwright: ${p.project}${p.environment ? ` on ${p.environment}` : ''}, ${p.finishedAt.slice(0, 16).replace('T', ' ')} UTC`;
}

/** The test cycle's description, with a link back to the run and the marker of the entry that added it. */
export function cycleDescription(p: ZephyrPayload, idempotencyKey: string): string {
  const passed = p.results.filter((r) => r.status === 'passed').length;
  return [
    escapeHtml(`Results of a Chainwright run in project ${p.project}: ${passed} of ${p.results.length} ${p.results.length === 1 ? 'test' : 'tests'} passed.`),
    escapeHtml(`Environment: ${p.environment ?? 'none'}. Started by: ${p.startedBy}. Finished ${p.finishedAt}.`),
    back(p),
    marker(idempotencyKey),
  ].join('<br>');
}

/** An execution's comment: what happened in plain words, and the link back to the run. */
export function executionComment(r: ZephyrResult, p: ZephyrPayload): string {
  const rows = r.rows ? ` ${r.rows.passed} of ${r.rows.total} data rows passed.` : '';
  const what =
    r.status === 'passed'
      ? `Passed in Chainwright.${rows}`
      : r.status === 'failed'
        ? `Failed in Chainwright${r.step ? ` at "${r.step}"` : ''}: ${r.cause ?? 'a check failed.'}${rows}`
        : `Not run completely: some steps are plain English and not compiled yet. Compile them with the AI Author and run again.${rows}`;
  return [escapeHtml(what), escapeHtml(`Test: ${r.flowName} (${r.test}).`), back(p)].join('<br>');
}

/** Sends a run's results: finds the test cycle an earlier try added, or adds one, then adds the executions not there yet. */
export async function sendResults(payload: ZephyrPayload, idempotencyKey: string, ctx: Pick<ConnectorContext, 'secret'>, fetchImpl?: typeof fetch): Promise<ZephyrDelivered> {
  const t = payload.target;
  const token = await ctx.secret(t.tokenSecret);
  if (!token) throw new Error(`The Zephyr Scale token secret "${t.tokenSecret}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the results are tried again later.`);
  const zephyr = new ZephyrClient({ apiUrl: t.apiUrl, token }, fetchImpl);
  // An earlier try may have added the cycle and lost the answer: look for its marker among recent cycles.
  const earlier = (await zephyr.recentCycles(t.projectKey)).find((c) => c.description?.includes(marker(idempotencyKey)));
  const cycle = earlier ?? (await zephyr.addCycle(t.projectKey, { name: cycleName(payload), description: cycleDescription(payload, idempotencyKey) }));
  const done = earlier ? await zephyr.executedCases(cycle.key) : new Set<string>();
  for (const r of payload.results) {
    if (done.has(r.caseKey)) continue;
    await zephyr.addExecution({
      projectKey: t.projectKey,
      testCaseKey: r.caseKey,
      testCycleKey: cycle.key,
      statusName: statusNameOf(r.status),
      comment: executionComment(r, payload),
      executionTime: Math.max(0, Math.round(r.durationMs)),
    });
    done.add(r.caseKey);
  }
  return { cycleKey: cycle.key, url: cycleUrl(t, cycle.key), results: payload.results.length };
}

/**
 * The Zephyr Scale connector (ADR 0029, ADR 0054): a `results` sink that adds a test cycle for a Chainwright run and
 * an execution for each mapped test case. Delivered through the outbox, so a failure is retried and a run is never
 * added twice. Its health checks the token against the project in `ctx.settings` (apiUrl, tokenSecret, projectKey).
 */
export function zephyrConnector(fetchImpl?: typeof fetch): Connector {
  return defineConnector({
    id: 'zephyr',
    name: 'Zephyr Scale',
    // The default secret name; each project can name its own in tokenSecret.
    auth: { kind: 'api-token', secrets: ['zephyr_api_token'] },
    sinks: {
      results: async ({ payload, idempotencyKey }, ctx) => {
        try {
          return { ...(await sendResults(payload as unknown as ZephyrPayload, idempotencyKey, ctx, fetchImpl)) };
        } catch (err) {
          if (err instanceof ZephyrError && !err.retry) {
            ctx.log(`Zephyr Scale results for ${idempotencyKey} were given up: ${err.message}`);
            throw new PermanentDeliveryError(err.message);
          }
          throw err;
        }
      },
    },
    health: async (ctx) => {
      const s = ctx.settings as Partial<ZephyrTarget>;
      if (!s.apiUrl || !s.tokenSecret || !s.projectKey) return { state: 'down', message: 'Zephyr Scale is not set up for this project.' };
      const token = await ctx.secret(s.tokenSecret);
      if (!token) return { state: 'down', message: `The Zephyr Scale token secret "${s.tokenSecret}" is not set.` };
      try {
        await new ZephyrClient({ apiUrl: s.apiUrl, token }, fetchImpl).project(s.projectKey);
        return { state: 'ok', message: `Zephyr Scale answers for project ${s.projectKey}.` };
      } catch (err) {
        if (err instanceof ZephyrError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
