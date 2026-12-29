import { defineConnector, PermanentDeliveryError, type Connector, type ConnectorContext } from '@chainwright/connector-sdk';
import { TestRailClient, TestRailError, TESTRAIL_STATUS } from './client.js';

/** Where a project's results go (ADR 0053). Never a secret value: `keySecret` names the secret that holds the API key. */
export interface TestRailTarget {
  site: string;
  email: string;
  /** The name of the secret with the account's API key, in the API's secret store. */
  keySecret: string;
  projectId: number;
  /** The suite the cases are in; needed when the project keeps several suites, otherwise null. */
  suiteId: number | null;
}

/** One test's result in a run, mapped to its TestRail case. */
export interface TestRailResult {
  caseId: number;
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

/** What the `results` sink delivers: one Chainwright run's results as one TestRail test run. */
export interface ResultsPayload {
  target: TestRailTarget;
  runId: string;
  project: string;
  environment: string | null;
  /** How the run started, for example "A schedule". */
  startedBy: string;
  finishedAt: string;
  /** The run in the studio; null when CW_STUDIO_URL is not set. */
  runUrl: string | null;
  results: TestRailResult[];
}

/** What a delivered entry returns, kept with its outbox entry. */
export interface ResultsDelivered {
  testRunId: number;
  url: string;
  results: number;
}

/** The marker that says which outbox entry added a test run, so a repeated delivery finds it instead of adding another. */
export const marker = (idempotencyKey: string): string => `chainwright:${idempotencyKey}`;

/** TestRail's status for a test's result: passed, failed, or retest for a test with steps not compiled yet. */
export function statusIdOf(status: TestRailResult['status']): number {
  return status === 'passed' ? TESTRAIL_STATUS.passed : status === 'failed' ? TESTRAIL_STATUS.failed : TESTRAIL_STATUS.retest;
}

/** A duration as TestRail writes it (`1m 5s`); undefined under a second, which TestRail does not take. */
export function elapsedOf(ms: number): string | undefined {
  const total = Math.round(ms / 1000);
  if (total < 1) return undefined;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h ? `${h}h` : '', m ? `${m}m` : '', s ? `${s}s` : ''].filter(Boolean).join(' ');
}

const back = (p: ResultsPayload): string => (p.runUrl ? `[Open the run in Chainwright](${p.runUrl})` : `Run ${p.runId} in Chainwright project ${p.project}.`);

/** The test run's name: `Chainwright: payments on staging, 2026-12-29 09:00 UTC`. */
export function testRunName(p: ResultsPayload): string {
  const when = p.finishedAt.slice(0, 16).replace('T', ' ');
  return `Chainwright: ${p.project}${p.environment ? ` on ${p.environment}` : ''}, ${when} UTC`;
}

/** The test run's description, with a link back to the run and the marker of the entry that added it. */
export function testRunDescription(p: ResultsPayload, idempotencyKey: string): string {
  const passed = p.results.filter((r) => r.status === 'passed').length;
  return [
    `Results of a Chainwright run in project ${p.project}: ${passed} of ${p.results.length} ${p.results.length === 1 ? 'test' : 'tests'} passed.`,
    `Environment: ${p.environment ?? 'none'}. Started by: ${p.startedBy}. Finished ${p.finishedAt}.`,
    back(p),
    marker(idempotencyKey),
  ].join('\n\n');
}

/** A result's comment: what happened in plain words, and the link back to the run. */
export function resultComment(r: TestRailResult, p: ResultsPayload): string {
  const rows = r.rows ? ` ${r.rows.passed} of ${r.rows.total} data rows passed.` : '';
  const what =
    r.status === 'passed'
      ? `Passed in Chainwright.${rows}`
      : r.status === 'failed'
        ? `Failed in Chainwright${r.step ? ` at "${r.step}"` : ''}: ${r.cause ?? 'a check failed.'}${rows}`
        : `Not run completely: some steps are plain English and not compiled yet. Compile them with the AI Author and run again.${rows}`;
  return `${what}\n\nTest: ${r.flowName} (${r.test}).\n\n${back(p)}`;
}

/** Sends a run's results: finds the test run an earlier try added, or adds one, then adds the results not there yet. */
export async function sendResults(payload: ResultsPayload, idempotencyKey: string, ctx: Pick<ConnectorContext, 'secret'>, fetchImpl?: typeof fetch): Promise<ResultsDelivered> {
  const t = payload.target;
  const key = await ctx.secret(t.keySecret);
  if (!key) throw new Error(`The TestRail API key secret "${t.keySecret}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the results are tried again later.`);
  const testrail = new TestRailClient({ site: t.site, email: t.email, key }, fetchImpl);
  // An earlier try may have added the test run and lost the answer: look for its marker among recent runs.
  const since = Date.parse(payload.finishedAt) / 1000 - 3600;
  const earlier = (await testrail.runsSince(t.projectId, since)).find((r) => r.description?.includes(marker(idempotencyKey)));
  const run =
    earlier ??
    (await testrail.addRun(t.projectId, {
      suiteId: t.suiteId,
      name: testRunName(payload),
      description: testRunDescription(payload, idempotencyKey),
      caseIds: [...new Set(payload.results.map((r) => r.caseId))],
    }));
  const done = earlier ? await testrail.resultCases(run.id) : new Set<number>();
  const missing = payload.results.filter((r) => !done.has(r.caseId));
  if (missing.length > 0) {
    await testrail.addResults(
      run.id,
      missing.map((r) => {
        const elapsed = elapsedOf(r.durationMs);
        return { caseId: r.caseId, statusId: statusIdOf(r.status), comment: resultComment(r, payload), ...(elapsed ? { elapsed } : {}) };
      }),
    );
  }
  return { testRunId: run.id, url: run.url, results: payload.results.length };
}

/**
 * The TestRail connector (ADR 0029, ADR 0053): a `results` sink that adds a TestRail test run for a Chainwright run,
 * with the mapped cases, and adds each case's result. Delivered through the outbox, so a failure is retried and a run
 * is never added twice. Its health checks the account in `ctx.settings` (site, email, keySecret).
 */
export function testRailConnector(fetchImpl?: typeof fetch): Connector {
  return defineConnector({
    id: 'testrail',
    name: 'TestRail',
    // The default secret name; each project can name its own in keySecret.
    auth: { kind: 'api-token', secrets: ['testrail_api_key'] },
    sinks: {
      results: async ({ payload, idempotencyKey }, ctx) => {
        try {
          return { ...(await sendResults(payload as unknown as ResultsPayload, idempotencyKey, ctx, fetchImpl)) };
        } catch (err) {
          if (err instanceof TestRailError && !err.retry) {
            ctx.log(`TestRail results for ${idempotencyKey} were given up: ${err.message}`);
            throw new PermanentDeliveryError(err.message);
          }
          throw err;
        }
      },
    },
    health: async (ctx) => {
      const s = ctx.settings as Partial<TestRailTarget>;
      if (!s.site || !s.email || !s.keySecret) return { state: 'down', message: 'TestRail is not set up for this project.' };
      const key = await ctx.secret(s.keySecret);
      if (!key) return { state: 'down', message: `The TestRail API key secret "${s.keySecret}" is not set.` };
      try {
        const me = await new TestRailClient({ site: s.site, email: s.email, key }, fetchImpl).user(s.email);
        return { state: 'ok', message: `Signed in to TestRail as ${me.name}.` };
      } catch (err) {
        if (err instanceof TestRailError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
