import { createHash } from 'node:crypto';
import { defineConnector, PermanentDeliveryError, type Connector, type ConnectorContext } from '@chainwright/connector-sdk';
import { JiraClient, JiraError, type AdfDoc } from './client.js';

/** Where a project's defects go (ADR 0033). Never a secret value: `tokenSecret` names the secret that holds it. */
export interface JiraTarget {
  site: string;
  projectKey: string;
  issueType: string;
  email: string;
  /** The name of the secret with the account's API token, in the API's secret store. */
  tokenSecret: string;
  /** Added to every issue, after `chainwright` and the test's own label. */
  labels: string[];
}

/** One failing test of one run, in plain words. */
export interface DefectReport {
  runId: string;
  project: string;
  /** The test's file, or its flow id when it has no file. */
  test: string;
  flowName: string;
  environment: string | null;
  /** How the run started, for example "Pull request #12 by amina" or "A schedule". */
  startedBy: string;
  /** The failing step, as the test names it. */
  step: string | null;
  /** The data row, for a test with a dataset. */
  row: string | null;
  /** Why it failed, in plain words. */
  cause: string;
  /** Checks that failed: what was expected and what came back. */
  checks: { what: string; expected: string; actual: string }[];
  /** The run in the studio, where the evidence is; null when CW_STUDIO_URL is not set. */
  runUrl: string | null;
  /** The JUnit report through the API. */
  reportUrl: string | null;
  finishedAt: string;
  /** What the failure most likely is (build plan 12.5, ADR 0048); missing or null when it was not classified. */
  triage?: DefectTriage | null;
}

/** A failing test's triage, as an issue shows it. */
export interface DefectTriage {
  category: 'product_bug' | 'test_needs_update' | 'environment' | 'flaky';
  confidence: number | null;
  summary: string;
  nextStep: string | null;
  /** `rule` or `model`. */
  source: string;
}

const CATEGORY_WORDS: Record<DefectTriage['category'], string> = {
  product_bug: 'Product bug',
  test_needs_update: 'Test needs updating',
  environment: 'Environment problem',
  flaky: 'Flaky test',
};

/** The triage in one line: `Product bug (86% sure, by the model): ...`. */
export function triageLine(t: DefectTriage): string {
  const sure = t.confidence === null ? '' : `${Math.round(t.confidence * 100)}% sure, `;
  return `${CATEGORY_WORDS[t.category] ?? t.category} (${sure}by ${t.source === 'model' ? 'the model' : 'a rule'}): ${t.summary}`;
}

/** What the `defect` sink delivers. */
export interface DefectPayload {
  target: JiraTarget;
  /** Names the test across runs; the open issue with this label is commented instead of filing another. */
  fingerprint: string;
  report: DefectReport;
}

/** What a delivered defect returns, kept with its outbox entry. */
export interface DefectResult {
  issueKey: string;
  url: string;
  action: 'created' | 'commented';
}

/** The label that names one test of one project in Jira: `chainwright-` and 12 hex characters. */
export function defectFingerprint(projectId: string, test: string): string {
  return `chainwright-${createHash('sha256').update(`${projectId}:${test}`).digest('hex').slice(0, 12)}`;
}

const text = (t: string, marks?: unknown[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });
const link = (t: string, href: string) => text(t, [{ type: 'link', attrs: { href } }]);
const para = (...content: unknown[]) => ({ type: 'paragraph', content });
const strong = (t: string) => text(t, [{ type: 'strong' }]);
const code = (t: string) => text(t || ' ', [{ type: 'code' }]);

/** The marker that says which outbox entry wrote an issue or comment, so a repeated delivery finds it. */
export const marker = (idempotencyKey: string): string => `chainwright:${idempotencyKey}`;

function details(r: DefectReport): unknown[] {
  const out: unknown[] = [
    para(strong('Test: '), text(`${r.flowName} (`), code(r.test), text(')')),
    para(strong('Failing step: '), text(r.step ?? 'The test could not run')),
    ...(r.row ? [para(strong('Data row: '), text(r.row))] : []),
    para(strong('Cause: '), text(r.cause)),
    ...(r.triage ? [para(strong('Triage: '), text(triageLine(r.triage))), ...(r.triage.nextStep ? [para(strong('Next step: '), text(r.triage.nextStep))] : [])] : []),
  ];
  if (r.checks.length > 0) {
    out.push({
      type: 'bulletList',
      content: r.checks.map((c) => ({ type: 'listItem', content: [para(text(`${c.what}: expected `), code(c.expected), text(', got '), code(c.actual))] })),
    });
  }
  out.push(para(strong('Environment: '), text(r.environment ?? 'none'), text('. '), strong('Started by: '), text(r.startedBy), text(`. Finished ${r.finishedAt}.`)));
  const links: unknown[] = [];
  if (r.runUrl) links.push(link('Open the run in Chainwright', r.runUrl), text(' (steps, requests, responses and screenshots)'));
  if (r.reportUrl) links.push(...(links.length ? [text('. ')] : []), link('JUnit report', r.reportUrl));
  out.push(links.length > 0 ? para(...links) : para(text(`Run ${r.runId} in Chainwright project ${r.project}.`)));
  return out;
}

/** The new issue's description. */
export function issueDescription(r: DefectReport, idempotencyKey: string): AdfDoc {
  return {
    type: 'doc',
    version: 1,
    content: [
      para(text(`The Chainwright test "${r.flowName}" failed in project ${r.project}. Later failures of this test are added as comments while this issue is open.`)),
      ...details(r),
      para(text(marker(idempotencyKey), [{ type: 'subsup', attrs: { type: 'sub' } }])),
    ],
  };
}

/** A comment for another failure of a test that already has an open issue. */
export function issueComment(r: DefectReport, idempotencyKey: string): AdfDoc {
  return { type: 'doc', version: 1, content: [para(text('The test failed again.')), ...details(r), para(text(marker(idempotencyKey), [{ type: 'subsup', attrs: { type: 'sub' } }]))] };
}

/** One line for the issue's summary. */
export function issueSummary(r: DefectReport): string {
  return `${r.flowName} fails${r.step ? ` at "${r.step}"` : ''}`;
}

const mentions = (doc: unknown, idempotencyKey: string): boolean => JSON.stringify(doc ?? '').includes(marker(idempotencyKey));

/** Files a defect: comments on the test's open issue, or creates one. A repeated delivery finds its earlier write. */
export async function fileDefect(payload: DefectPayload, idempotencyKey: string, ctx: Pick<ConnectorContext, 'secret'>, fetchImpl?: typeof fetch): Promise<DefectResult> {
  const t = payload.target;
  const token = await ctx.secret(t.tokenSecret);
  if (!token) throw new Error(`The Jira API token secret "${t.tokenSecret}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the defect is tried again later.`);
  const jira = new JiraClient({ site: t.site, email: t.email, token }, fetchImpl);
  const open = await jira.findOpen(t.projectKey, payload.fingerprint);
  if (open) {
    if (mentions(open.description, idempotencyKey)) return { issueKey: open.key, url: open.url, action: 'created' };
    const comments = await jira.comments(open.key);
    if (!comments.some((c) => mentions(c, idempotencyKey))) await jira.comment(open.key, issueComment(payload.report, idempotencyKey));
    return { issueKey: open.key, url: open.url, action: 'commented' };
  }
  const created = await jira.createIssue({
    projectKey: t.projectKey,
    issueType: t.issueType,
    summary: issueSummary(payload.report),
    description: issueDescription(payload.report, idempotencyKey),
    labels: [...new Set(['chainwright', payload.fingerprint, ...t.labels])],
  });
  return { issueKey: created.key, url: created.url, action: 'created' };
}

/**
 * The Jira connector (ADR 0029, ADR 0033): a `defect` sink that files a failing test as a Jira issue, or comments on
 * the open issue already filed for that test. Delivered through the outbox, so a failure is retried and never filed
 * twice. Its health checks the account in `ctx.settings` (site, email, tokenSecret).
 */
export function jiraConnector(fetchImpl?: typeof fetch): Connector {
  return defineConnector({
    id: 'jira',
    name: 'Jira',
    // The default secret name; each project can name its own in tokenSecret.
    auth: { kind: 'api-token', secrets: ['jira_api_token'] },
    sinks: {
      defect: async ({ payload, idempotencyKey }, ctx) => {
        try {
          return { ...(await fileDefect(payload as unknown as DefectPayload, idempotencyKey, ctx, fetchImpl)) };
        } catch (err) {
          if (err instanceof JiraError && !err.retry) throw new PermanentDeliveryError(err.message);
          throw err;
        }
      },
    },
    health: async (ctx) => {
      const s = ctx.settings as Partial<JiraTarget>;
      if (!s.site || !s.email || !s.tokenSecret) return { state: 'down', message: 'Jira is not set up for this project.' };
      const token = await ctx.secret(s.tokenSecret);
      if (!token) return { state: 'down', message: `The Jira API token secret "${s.tokenSecret}" is not set.` };
      try {
        const me = await new JiraClient({ site: s.site, email: s.email, token }, fetchImpl).myself();
        return { state: 'ok', message: `Signed in to Jira as ${me.displayName}.` };
      } catch (err) {
        if (err instanceof JiraError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
