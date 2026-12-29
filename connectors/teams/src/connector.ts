import { defineConnector, noticeDuration, noticeHeadline, PermanentDeliveryError, type Connector, type ConnectorContext, type RunNotice } from '@chainwright/connector-sdk';

/**
 * Posting run notices to Microsoft Teams (build plan 14.2, ADR 0051): a Teams workflow webhook ("When a Teams
 * webhook request is received" in the Workflows app) takes a message with one Adaptive Card and posts it to the
 * channel the workflow names. The webhook's address is the secret; it is read when a message is sent and never kept.
 */

export type TeamsErrorCode = 'teams_refused' | 'teams_auth' | 'teams_gone' | 'teams_unreachable' | 'teams_error';

/** A Teams call failed. `retry` says whether trying again later can help. */
export class TeamsError extends Error {
  constructor(
    readonly code: TeamsErrorCode,
    message: string,
    readonly retry: boolean = code === 'teams_unreachable' || code === 'teams_error',
  ) {
    super(message);
    this.name = 'TeamsError';
  }
}

/** Where a project's Teams messages go. Never a secret value: `webhookSecret` names the secret with the webhook URL. */
export interface TeamsTarget {
  webhookSecret: string;
}

/** What the `notify` sink delivers. */
export interface NotifyPayload {
  target: TeamsTarget;
  notice: RunNotice;
}

/** A Teams message: one Adaptive Card, as workflow webhooks take it. */
export interface TeamsMessage {
  type: 'message';
  attachments: { contentType: 'application/vnd.microsoft.card.adaptive'; contentUrl: null; content: Record<string, unknown> }[];
}

/** True for an address Chainwright posts to: HTTPS, or HTTP to this machine (tests). No user name or password in it. */
export function isPostableUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

/** Text that shows as written in a card: the Markdown characters Teams reads are escaped, so a name cannot make a link. */
export function escapeCardText(s: string): string {
  return s.replace(/[\\*_[\]`~]/g, (c) => `\\${c}`);
}

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The card for a run notice: a headline, the failing tests, where and how it ran, and a button to the run. */
export function teamsMessage(n: RunNotice): TeamsMessage {
  const good = n.event === 'recovered' || n.status === 'passed';
  const color = n.event === 'test' ? 'Accent' : good ? 'Good' : n.status === 'failed' || n.event === 'failed' ? 'Attention' : 'Warning';
  const body: unknown[] = [{ type: 'TextBlock', text: escapeCardText(noticeHeadline(n)), weight: 'Bolder', size: 'Medium', color, wrap: true }];
  if (n.message) body.push({ type: 'TextBlock', text: escapeCardText(cut(n.message, 500)), wrap: true });
  for (const t of n.failing) {
    body.push({
      type: 'TextBlock',
      text: `- **${escapeCardText(cut(t.flowName, 100))}** (${escapeCardText(cut(t.test, 120))})${t.step ? ` at "${escapeCardText(cut(t.step, 100))}"` : ''}: ${escapeCardText(cut(t.cause, 200))}`,
      wrap: true,
      spacing: 'Small',
    });
  }
  if (n.moreFailing > 0) body.push({ type: 'TextBlock', text: `…and ${n.moreFailing} more failing ${n.moreFailing === 1 ? 'test' : 'tests'}.`, wrap: true, spacing: 'Small' });
  const took = noticeDuration(n.durationMs);
  if (n.event === 'test') {
    body.push({ type: 'TextBlock', text: `Sent by ${escapeCardText(n.startedBy)} from Project settings.`, wrap: true, isSubtle: true });
  } else {
    body.push({
      type: 'FactSet',
      facts: [
        { title: 'Environment', value: escapeCardText(n.environment ?? 'none') },
        { title: 'Started by', value: escapeCardText(n.startedBy) },
        ...(took ? [{ title: 'Took', value: took }] : []),
        { title: 'Run', value: n.runId },
      ],
    });
  }
  const content: Record<string, unknown> = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    msteams: { width: 'Full' },
    body,
    ...(n.runUrl ? { actions: [{ type: 'Action.OpenUrl', title: 'Open the run', url: n.runUrl }] } : {}),
  };
  return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content }] };
}

/** Posts a message to a workflow webhook. Teams answers 200 or 202 when the workflow took it. */
export async function postWorkflow(webhookUrl: string, message: TeamsMessage, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!isPostableUrl(webhookUrl)) {
    throw new TeamsError('teams_refused', "The Teams webhook secret does not hold an https:// address. Copy the URL from the workflow's \"When a Teams webhook request is received\" step into the secret.", false);
  }
  let res: Response;
  try {
    res = await fetchImpl(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new TeamsError('teams_unreachable', `Teams could not be reached: ${err instanceof Error ? err.message : String(err)}. The message is tried again later.`);
  }
  if (res.ok) return;
  const reason = `HTTP ${res.status}`;
  if (res.status === 429 || res.status >= 500) throw new TeamsError('teams_error', `Teams did not take the message (${reason}). It is tried again later.`);
  if (res.status === 401 || res.status === 403) throw new TeamsError('teams_auth', `Teams refused the webhook (${reason}). Check that the workflow lets anyone trigger it, or make a new one and put its URL in the secret.`);
  if (res.status === 404 || res.status === 410) throw new TeamsError('teams_gone', `Teams has no workflow at this webhook (${reason}): it was deleted or turned off. Turn it on, or make a new one and put its URL in the secret.`);
  throw new TeamsError('teams_refused', `Teams refused the message (${reason}).`, false);
}

/** Posts a notice; the secret is read when the message is sent. */
export async function notify(payload: NotifyPayload, ctx: Pick<ConnectorContext, 'secret'>, fetchImpl?: typeof fetch): Promise<{ via: 'workflow' }> {
  const name = payload.target.webhookSecret;
  const url = await ctx.secret(name);
  if (!url) throw new Error(`The Teams webhook secret "${name}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the message is tried again later.`);
  await postWorkflow(url.trim(), teamsMessage(payload.notice), fetchImpl);
  return { via: 'workflow' };
}

/**
 * The Teams connector (ADR 0029, ADR 0051): a `notify` sink that posts a run notice to a channel through a workflow
 * webhook. Delivered through the outbox, so a failed post is tried again, and a refused one is given up and logged.
 */
export function teamsConnector(fetchImpl?: typeof fetch): Connector {
  return defineConnector({
    id: 'teams',
    name: 'Microsoft Teams',
    auth: { kind: 'api-token', secrets: ['teams_webhook_url'] },
    notify: async ({ payload }, ctx) => {
      try {
        return { ...(await notify(payload as unknown as NotifyPayload, ctx, fetchImpl)) };
      } catch (err) {
        if (err instanceof TeamsError && !err.retry) {
          ctx.log(`A Teams message was given up: ${err.message}`);
          throw new PermanentDeliveryError(err.message);
        }
        throw err;
      }
    },
    // Teams is only checked by posting, so health says whether the secret is there.
    health: async (ctx) => {
      const name = (ctx.settings as { webhookSecret?: string }).webhookSecret;
      if (!name) return { state: 'down', message: 'Teams is not set up for this project.' };
      if (!(await ctx.secret(name))) return { state: 'down', message: `The Teams secret "${name}" is not set.` };
      return { state: 'ok', message: `The Teams secret "${name}" is set.` };
    },
  });
}
