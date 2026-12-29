import { defineConnector, PermanentDeliveryError, type Connector, type ConnectorContext } from '@chainwright/connector-sdk';
import { XrayClient, XrayError, type XrayStatus } from './client.js';

/** Where a project's results go (ADR 0055). Never a secret value: the two secret fields name the secrets that hold the API key. */
export interface XrayTarget {
  apiUrl: string;
  /** The name of the secret with the API key's client id, in the API's secret store. */
  clientIdSecret: string;
  /** The name of the secret with the API key's client secret. */
  clientSecretSecret: string;
  projectKey: string;
  /** The Jira site, such as https://acme.atlassian.net, for links to the test execution; null when not given. */
  jiraSite: string | null;
}

/** One test's result in a run, mapped to its Xray test. */
export interface XrayResult {
  /** The Xray test, such as PAY-12. */
  testKey: string;
  /** The test's file, or its flow id when it has no file. */
  test: string;
  flowName: string;
  status: 'passed' | 'failed' | 'incomplete';
  durationMs: number;
  step: string | null;
  cause: string | null;
  rows: { passed: number; total: number } | null;
}

/** What the `results` sink delivers: one Chainwright run's results as one Xray test execution. */
export interface XrayPayload {
  target: XrayTarget;
  runId: string;
  project: string;
  environment: string | null;
  startedBy: string;
  finishedAt: string;
  /** The run in the studio; null when CW_STUDIO_URL is not set. */
  runUrl: string | null;
  results: XrayResult[];
}

/** What a delivered entry returns, kept with its outbox entry. */
export interface XrayDelivered {
  executionKey: string;
  /** The test execution in Jira, when the link names the Jira site; otherwise null. */
  url: string | null;
  results: number;
}

/** The marker that says which outbox entry added a test execution, so a repeated delivery updates it instead of adding another. */
export const marker = (idempotencyKey: string): string => `chainwright:${idempotencyKey}`;

/** Xray's built-in status for a test's result. */
export function xrayStatusOf(status: XrayResult['status']): XrayStatus {
  return status === 'passed' ? 'PASSED' : status === 'failed' ? 'FAILED' : 'TODO';
}

const back = (p: XrayPayload): string => (p.runUrl ? `Open the run in Chainwright: ${p.runUrl}` : `Run ${p.runId} in Chainwright project ${p.project}.`);

/** The test execution in Jira. */
export function executionUrl(t: XrayTarget, key: string): string | null {
  return t.jiraSite ? `${t.jiraSite.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}` : null;
}

/** The test execution's summary: `Chainwright: payments on staging, 2026-12-29 09:00 UTC`. */
export function executionSummary(p: XrayPayload): string {
  const s = `Chainwright: ${p.project}${p.environment ? ` on ${p.environment}` : ''}, ${p.finishedAt.slice(0, 16).replace('T', ' ')} UTC`;
  return s.length > 255 ? `${s.slice(0, 254)}…` : s;
}

/** The test execution's description: plain text, with a link back to the run and the marker of the entry that added it. */
export function executionDescription(p: XrayPayload, idempotencyKey: string): string {
  const passed = p.results.filter((r) => r.status === 'passed').length;
  return [
    `Results of a Chainwright run in project ${p.project}: ${passed} of ${p.results.length} ${p.results.length === 1 ? 'test' : 'tests'} passed.`,
    `Environment: ${p.environment ?? 'none'}. Started by: ${p.startedBy}. Finished ${p.finishedAt}.`,
    back(p),
    marker(idempotencyKey),
  ].join('\n');
}

const seconds = (ms: number): string => `${(Math.max(0, ms) / 1000).toFixed(1)} s`;

/** A test run's comment: what happened in plain words, how long it took, and the link back to the run. */
export function testComment(r: XrayResult, p: XrayPayload): string {
  const rows = r.rows ? ` ${r.rows.passed} of ${r.rows.total} data rows passed.` : '';
  const what =
    r.status === 'passed'
      ? `Passed in Chainwright in ${seconds(r.durationMs)}.${rows}`
      : r.status === 'failed'
        ? `Failed in Chainwright${r.step ? ` at "${r.step}"` : ''}: ${r.cause ?? 'a check failed.'}${rows}`
        : `Not run completely: some steps are plain English and not compiled yet. Compile them with the AI Author and run again.${rows}`;
  return [what, `Test: ${r.flowName} (${r.test}).`, back(p)].join('\n');
}

/**
 * Sends a run's results: finds the test execution an earlier try added (by its marker), then imports the results,
 * into that one or a new one. Importing into the same test execution again only updates its results.
 */
export async function sendResults(payload: XrayPayload, idempotencyKey: string, ctx: Pick<ConnectorContext, 'secret'>, fetchImpl?: typeof fetch): Promise<XrayDelivered> {
  const t = payload.target;
  const clientId = await ctx.secret(t.clientIdSecret);
  const clientSecret = await ctx.secret(t.clientSecretSecret);
  for (const [name, value] of [[t.clientIdSecret, clientId], [t.clientSecretSecret, clientSecret]] as const) {
    if (!value) throw new Error(`The Xray secret "${name}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the results are tried again later.`);
  }
  const xray = new XrayClient({ apiUrl: t.apiUrl, clientId: clientId!, clientSecret: clientSecret! }, fetchImpl);
  // An earlier try may have added the test execution and lost the answer: look for its marker among recent ones.
  const earlier = (await xray.recentExecutions(t.projectKey)).find((e) => e.description.includes(marker(idempotencyKey)));
  const { key } = await xray.importExecution({
    ...(earlier ? { testExecutionKey: earlier.key } : {}),
    info: { project: t.projectKey, summary: executionSummary(payload), description: executionDescription(payload, idempotencyKey), finishDate: payload.finishedAt },
    tests: payload.results.map((r) => ({ testKey: r.testKey, status: xrayStatusOf(r.status), comment: testComment(r, payload) })),
  });
  return { executionKey: key, url: executionUrl(t, key), results: payload.results.length };
}

/**
 * The Xray connector (ADR 0029, ADR 0055): a `results` sink that imports a Chainwright run into Xray as a test
 * execution with a result per mapped test. Delivered through the outbox, so a failure is retried and a run is never
 * added twice. Its health checks the API key against the project in `ctx.settings` (apiUrl, clientIdSecret,
 * clientSecretSecret, projectKey).
 */
export function xrayConnector(fetchImpl?: typeof fetch): Connector {
  return defineConnector({
    id: 'xray',
    name: 'Xray',
    // The default secret names; each project can name its own.
    auth: { kind: 'api-token', secrets: ['xray_client_id', 'xray_client_secret'] },
    sinks: {
      results: async ({ payload, idempotencyKey }, ctx) => {
        try {
          return { ...(await sendResults(payload as unknown as XrayPayload, idempotencyKey, ctx, fetchImpl)) };
        } catch (err) {
          if (err instanceof XrayError && !err.retry) {
            ctx.log(`Xray results for ${idempotencyKey} were given up: ${err.message}`);
            throw new PermanentDeliveryError(err.message);
          }
          throw err;
        }
      },
    },
    health: async (ctx) => {
      const s = ctx.settings as Partial<XrayTarget>;
      if (!s.apiUrl || !s.clientIdSecret || !s.clientSecretSecret || !s.projectKey) return { state: 'down', message: 'Xray is not set up for this project.' };
      const clientId = await ctx.secret(s.clientIdSecret);
      const clientSecret = await ctx.secret(s.clientSecretSecret);
      if (!clientId || !clientSecret) return { state: 'down', message: `The Xray secret "${clientId ? s.clientSecretSecret : s.clientIdSecret}" is not set.` };
      try {
        await new XrayClient({ apiUrl: s.apiUrl, clientId, clientSecret }, fetchImpl).project(s.projectKey);
        return { state: 'ok', message: `Xray answers for project ${s.projectKey}.` };
      } catch (err) {
        if (err instanceof XrayError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
