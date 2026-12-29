import { defineConnector, noticeDuration, noticeHeadline, PermanentDeliveryError, type Connector, type ConnectorContext, type RunNotice } from '@chainwright/connector-sdk';
import { postMessage, postWebhook, SlackError, type SlackMessage } from './client.js';

/**
 * Where a project's Slack messages go (ADR 0051). Never a secret value: the fields name secrets in the API's secret
 * store. Either `webhookSecret` (an incoming webhook's URL) or `tokenSecret` (a bot token) with `channel`.
 */
export type SlackTarget = { webhookSecret: string } | { tokenSecret: string; channel: string };

/** What the `notify` sink delivers. */
export interface NotifyPayload {
  target: SlackTarget;
  notice: RunNotice;
}

/** What a delivered message returns, kept with its outbox entry. */
export interface NotifyResult {
  via: 'webhook' | 'token';
  /** The message's timestamp in the channel, for the bot token way; null for webhooks, which do not say. */
  ts: string | null;
}

/** Text safe inside Slack mrkdwn: `&`, `<` and `>` are escaped, so nothing in it becomes a link or a mention. */
export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

const ICON: Record<string, string> = { failed: ':x:', recovered: ':white_check_mark:', test: ':wave:' };

/** The message for a run notice: a headline, the failing tests, where and how it ran, and a button to the run. */
export function slackMessage(n: RunNotice): SlackMessage {
  const headline = noticeHeadline(n);
  const icon = ICON[n.event] ?? (n.status === 'passed' ? ':white_check_mark:' : n.status === 'failed' ? ':x:' : ':warning:');
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: `${icon} *${escapeMrkdwn(headline)}*` } }];
  if (n.message) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: escapeMrkdwn(cut(n.message, 500)) } });
  if (n.failing.length > 0) {
    const lines = n.failing.map((t) => `• *${escapeMrkdwn(cut(t.flowName, 100))}* (\`${escapeMrkdwn(cut(t.test, 120))}\`)${t.step ? ` at "${escapeMrkdwn(cut(t.step, 100))}"` : ''}: ${escapeMrkdwn(cut(t.cause, 200))}`);
    if (n.moreFailing > 0) lines.push(`…and ${n.moreFailing} more failing ${n.moreFailing === 1 ? 'test' : 'tests'}.`);
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } });
  }
  const took = noticeDuration(n.durationMs);
  const facts = n.event === 'test' ? [`Sent by ${n.startedBy} from Project settings`] : [`Environment: ${n.environment ?? 'none'}`, `Started by: ${n.startedBy}`, ...(took ? [`Took ${took}`] : []), `Run ${n.runId}`];
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: escapeMrkdwn(facts.join(' · ')) }] });
  if (n.runUrl) blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open the run' }, url: n.runUrl }] });
  return { text: n.runUrl ? `${headline}. ${n.runUrl}` : headline, blocks };
}

/** Posts a notice. Webhook or bot token, as the target says; the secret is read when the message is sent. */
export async function notify(payload: NotifyPayload, ctx: Pick<ConnectorContext, 'secret'>, fetchImpl?: typeof fetch): Promise<NotifyResult> {
  const message = slackMessage(payload.notice);
  const t = payload.target;
  if ('webhookSecret' in t) {
    const url = await ctx.secret(t.webhookSecret);
    if (!url) throw new Error(`The Slack webhook secret "${t.webhookSecret}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the message is tried again later.`);
    await postWebhook(url.trim(), message, fetchImpl);
    return { via: 'webhook', ts: null };
  }
  const token = await ctx.secret(t.tokenSecret);
  if (!token) throw new Error(`The Slack bot token secret "${t.tokenSecret}" is not set. Add it to the API's secret store (CW_SECRETS_DIR); the message is tried again later.`);
  const posted = await postMessage({ token: token.trim(), channel: t.channel }, message, fetchImpl);
  return { via: 'token', ts: posted.ts };
}

/**
 * The Slack connector (ADR 0029, ADR 0051): a `notify` sink that posts a run notice to a channel. Delivered through
 * the outbox, so a failed post is tried again, and a refused one (a removed webhook, a wrong channel) is given up with
 * the reason.
 */
export function slackConnector(fetchImpl?: typeof fetch): Connector {
  return defineConnector({
    id: 'slack',
    name: 'Slack',
    // The default secret name; each channel can name its own.
    auth: { kind: 'api-token', secrets: ['slack_webhook_url'] },
    notify: async ({ payload }, ctx) => {
      try {
        return { ...(await notify(payload as unknown as NotifyPayload, ctx, fetchImpl)) };
      } catch (err) {
        if (err instanceof SlackError && !err.retry) {
          ctx.log(`A Slack message was given up: ${err.message}`);
          throw new PermanentDeliveryError(err.message);
        }
        throw err;
      }
    },
    // Slack is only checked by posting, so health says whether the secret is there; a test message checks the rest.
    health: async (ctx) => {
      const s = ctx.settings as { webhookSecret?: string; tokenSecret?: string };
      const name = s.webhookSecret ?? s.tokenSecret;
      if (!name) return { state: 'down', message: 'Slack is not set up for this project.' };
      if (!(await ctx.secret(name))) return { state: 'down', message: `The Slack secret "${name}" is not set.` };
      return { state: 'ok', message: `The Slack secret "${name}" is set.` };
    },
  });
}
