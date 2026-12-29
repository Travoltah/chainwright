/**
 * Notifications (build plan 14.1, ADR 0051).
 *
 * - GET    /v1/projects/:projectId/notifications  the project's chat channels and rules (Viewer).
 * - PUT    /v1/projects/:projectId/notifications  sets them (Admin); every secret a channel names must be set.
 * - DELETE /v1/projects/:projectId/notifications  removes them (Admin): no more messages.
 * - POST   /v1/projects/:projectId/notifications/test  sends a test message to one channel now (Admin, build plan 14.3).
 *
 * RunNotifier looks at runs as they finish. Each rule that matches a run (on failure, on recovery or on every run,
 * optionally only in some environments) picks a channel; each picked channel gets one message for the run, queued in
 * the connector outbox, which posts it and tries again when the chat service is busy.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Param, Post, Put, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { MAX_NOTICE_TESTS, testNotice, type RunNotice } from '@chainwright/connector-sdk';
import { SECRET_NAME, type SecretProvider } from '@chainwright/engine';
import { notify as notifySlack, SlackError, type SlackTarget } from '@chainwright/slack';
import { notify as notifyTeams, TeamsError, type TeamsTarget } from '@chainwright/teams';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import { NOTIFY_WHEN, type NotificationChannel, type NotificationSettings, type NotifyWhen, type RunStatusValue } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { SECRET_PROVIDER } from '../runs/executor.js';
import { ZodPipe } from '../validation.js';
import { failingTests, startedByOf } from './jira.js';
import { findProject } from './lookup.js';

const secretName = (what: string) => z.string().trim().regex(SECRET_NAME, `${what} is a secret name of lower-case letters, digits and underscores, such as slack_webhook_url`);

const Channel = z
  .strictObject({
    /** What rules call the channel, such as payments-alerts. */
    name: z.string().trim().regex(/^[a-z][a-z0-9-]{0,39}$/, 'name is 1 to 40 lower-case letters, digits and dashes, starting with a letter, such as payments-alerts'),
    /** slack, or teams for a Microsoft Teams workflow webhook. */
    type: z.enum(['slack', 'teams']),
    /** The secret that holds the webhook's URL. Default slack_webhook_url (Slack, when no tokenSecret is given) or teams_webhook_url. */
    webhookSecret: secretName('webhookSecret').optional(),
    /** The secret that holds a bot token (xoxb-…), for posting with chat.postMessage; needs `channel`. */
    tokenSecret: secretName('tokenSecret').optional(),
    /** The Slack channel for a bot token: #name or a channel id such as C0123456789. */
    channel: z
      .string()
      .trim()
      .regex(/^(#[a-z0-9][a-z0-9._-]{0,79}|[CGD][A-Z0-9]{6,20})$/, 'channel is a Slack channel such as #payments-alerts, or its id such as C0123456789')
      .optional(),
  })
  .superRefine((c, ctx) => {
    if (c.type === 'teams') {
      if (c.tokenSecret) ctx.addIssue({ code: 'custom', path: ['tokenSecret'], message: 'a Teams channel posts through a workflow webhook; give webhookSecret, not tokenSecret' });
      if (c.channel) ctx.addIssue({ code: 'custom', path: ['channel'], message: 'a Teams workflow webhook posts to the channel the workflow names; leave channel out' });
      return;
    }
    if (c.webhookSecret && c.tokenSecret) ctx.addIssue({ code: 'custom', path: ['tokenSecret'], message: 'give webhookSecret or tokenSecret, not both' });
    if (c.tokenSecret && !c.channel) ctx.addIssue({ code: 'custom', path: ['channel'], message: 'a bot token needs the channel to post to, such as #payments-alerts' });
    if (c.channel && !c.tokenSecret) ctx.addIssue({ code: 'custom', path: ['channel'], message: 'an incoming webhook posts to its own channel; give channel only with tokenSecret' });
  });

const Rule = z.strictObject({
  /** The channel's name. */
  channel: z.string().trim().min(1),
  /** failure: every failed run. recovery: a passing run after a failed run of the same tests. every_run: every finished run. */
  when: z.enum(NOTIFY_WHEN as unknown as [NotifyWhen, ...NotifyWhen[]]),
  /** Only runs in these environments. Default: every run. */
  environments: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
});

/** Body of `PUT /v1/projects/:projectId/notifications`. */
export const NotificationsBody = z
  .strictObject({
    channels: z.array(Channel).min(1, 'add at least one channel').max(20),
    rules: z.array(Rule).max(50),
  })
  .superRefine((b, ctx) => {
    const names = new Set<string>();
    b.channels.forEach((c, i) => {
      if (names.has(c.name)) ctx.addIssue({ code: 'custom', path: ['channels', i, 'name'], message: `two channels are named "${c.name}"; give each its own name` });
      names.add(c.name);
    });
    b.rules.forEach((r, i) => {
      if (!names.has(r.channel)) ctx.addIssue({ code: 'custom', path: ['rules', i, 'channel'], message: `no channel is named "${r.channel}"; use one of: ${[...names].join(', ')}` });
    });
  });
type NotificationsBody = z.infer<typeof NotificationsBody>;

/** Body of `POST /v1/projects/:projectId/notifications/test`. */
export const TestMessageBody = z.strictObject({
  /** The channel's name. */
  channel: z.string().trim().min(1),
});
type TestMessageBody = z.infer<typeof TestMessageBody>;

export type NotificationsView = NotificationSettings;

/** The channel as stored: the webhook way by default. */
export function storedChannel(c: NotificationsBody['channels'][number]): NotificationChannel {
  if (c.type === 'teams') return { name: c.name, type: 'teams', webhookSecret: c.webhookSecret ?? 'teams_webhook_url' };
  return c.tokenSecret ? { name: c.name, type: 'slack', tokenSecret: c.tokenSecret, channel: c.channel ?? '' } : { name: c.name, type: 'slack', webhookSecret: c.webhookSecret ?? 'slack_webhook_url' };
}

/** Where a channel's messages go, as its connector's notify payload names it: the channel without its name and type. */
export function targetOf(c: NotificationChannel): SlackTarget | TeamsTarget {
  return 'webhookSecret' in c ? { webhookSecret: c.webhookSecret } : { tokenSecret: c.tokenSecret, channel: c.channel };
}

const secretOf = (c: NotificationChannel): string => ('webhookSecret' in c ? c.webhookSecret : c.tokenSecret);

/** The outbox key of one run's message to one channel. */
export const noticeKey = (runId: string, channel: string): string => `notify:${runId}:${channel}`;

const BAD: RunStatusValue[] = ['failed', 'error'];
/** Statuses that say how the tests did; cancelled and incomplete runs are not compared against. */
const DECIDED: RunStatusValue[] = ['passed', 'failed', 'error'];
const FINISHED: RunStatusValue[] = ['passed', 'failed', 'error', 'incomplete', 'cancelled'];

/** Which rules a finished run matches, and so which channels get a message. */
export function channelsFor(rules: NotificationSettings['rules'], run: { status: string; environment: string | null; recovered: boolean }): string[] {
  const bad = BAD.includes(run.status as RunStatusValue);
  const out = new Set<string>();
  for (const r of rules) {
    if (r.environments.length > 0 && !r.environments.includes(run.environment ?? '')) continue;
    if (r.when === 'every_run' || (r.when === 'failure' && bad) || (r.when === 'recovery' && run.recovered)) out.add(r.channel);
  }
  return [...out];
}

/** Tests by outcome, from the run summary: each flow is a test, and each file that could not run is a failed one. */
export function testCounts(summary: Record<string, unknown> | null): RunNotice['tests'] {
  const s = (summary ?? {}) as { flows?: { status?: string }[]; problems?: unknown[] };
  const flows = Array.isArray(s.flows) ? s.flows : [];
  const problems = Array.isArray(s.problems) ? s.problems.length : 0;
  const passed = flows.filter((f) => f?.status === 'passed').length;
  const failed = flows.filter((f) => f?.status === 'failed' || f?.status === 'error').length + problems;
  return { total: flows.length + problems, passed, failed };
}

@Injectable()
export class RunNotifier implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('RunNotifier');
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(ConnectorOutbox) private readonly outbox: ConnectorOutbox,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.sweeping ??= this.notifyFinishedRuns()
        .catch((err: unknown) => this.logger.warn(`Queuing run notifications failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** True when the last decided run of the same tests in the same environment, before this one, failed. */
  private async followsFailure(r: { id: string; project_id: string; environment_name: string | null; selection: Record<string, unknown>; finished_at: Date }): Promise<boolean> {
    const same = (key: string) => sql<boolean>`coalesce(runs.selection->${key}, 'null'::jsonb) = ${JSON.stringify(r.selection[key] ?? null)}::jsonb`;
    const prev = await this.db
      .selectFrom('runs')
      .select(['status'])
      .where('project_id', '=', r.project_id)
      .where('id', '!=', r.id)
      .where(sql<boolean>`environment_name is not distinct from ${r.environment_name}`)
      .where('status', 'in', DECIDED)
      .where('finished_at', '<=', r.finished_at)
      .where(same('paths'))
      .where(same('tags'))
      .where(same('excludeTags'))
      .where(same('row'))
      .orderBy('finished_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return prev !== undefined && BAD.includes(prev.status);
  }

  /** Queues the messages of runs that finished since their project set notifications, once per run. */
  async notifyFinishedRuns(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select([
        'runs.id',
        'runs.project_id',
        'runs.environment_name',
        'runs.status',
        'runs.selection',
        'runs.trigger',
        'runs.trigger_details',
        'runs.created_by',
        'runs.summary',
        'runs.message',
        'runs.started_at',
        'runs.finished_at',
        'projects.slug',
        'projects.name',
        'projects.notifications',
      ])
      .where('runs.notified_at', 'is', null)
      .where('runs.finished_at', 'is not', null)
      .where('runs.status', 'in', FINISHED)
      .where('projects.notifications', 'is not', null)
      .where(sql<boolean>`runs.finished_at >= (projects.notifications->>'since')::timestamptz`)
      .orderBy('runs.finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      const settings = r.notifications as NotificationSettings;
      const finishedAt = r.finished_at ?? new Date();
      const recovered = r.status === 'passed' && (await this.followsFailure({ ...r, finished_at: finishedAt }));
      const picked = channelsFor(settings.rules, { status: r.status, environment: r.environment_name, recovered });
      if (picked.length > 0) {
        const notice = await this.notice(r, finishedAt, recovered);
        for (const name of picked) {
          const channel = settings.channels.find((c) => c.name === name);
          if (!channel) continue;
          // Both connectors' notify payloads are { target, notice }; the target is the channel without its name and type.
          const payload = { target: targetOf(channel), notice };
          await this.outbox.enqueue({ connector: channel.type, operation: 'notify', idempotencyKey: noticeKey(r.id, name), projectId: r.project_id, payload: payload as unknown as Record<string, unknown> });
        }
      }
      await this.db.updateTable('runs').set({ notified_at: new Date() }).where('id', '=', r.id).execute();
    }
  }

  private async notice(
    r: { id: string; slug: string; name: string; status: string; environment_name: string | null; trigger: string; trigger_details: Record<string, unknown> | null; created_by: string; summary: Record<string, unknown> | null; message: string | null; started_at: Date | null },
    finishedAt: Date,
    recovered: boolean,
  ): Promise<RunNotice> {
    const bad = BAD.includes(r.status as RunStatusValue);
    const failing = bad
      ? failingTests(
          await this.db.selectFrom('run_steps').select(['flow_file', 'flow_id', 'label', 'step_id', 'message', 'outputs', 'row_label', 'status']).where('run_id', '=', r.id).orderBy('position').execute(),
          r.summary,
        )
      : [];
    const duration = (r.summary as { durationMs?: unknown } | null)?.durationMs;
    return {
      event: bad ? 'failed' : recovered ? 'recovered' : 'finished',
      runId: r.id,
      project: r.slug,
      projectName: r.name,
      status: r.status,
      environment: r.environment_name,
      startedBy: startedByOf(r),
      tests: testCounts(r.summary),
      durationMs: typeof duration === 'number' ? duration : r.started_at ? finishedAt.getTime() - r.started_at.getTime() : null,
      message: r.status === 'error' ? r.message : null,
      failing: failing.slice(0, MAX_NOTICE_TESTS).map((t) => ({ test: t.test, flowName: t.flowName, step: t.step, cause: t.cause })),
      moreFailing: Math.max(0, failing.length - MAX_NOTICE_TESTS),
      runUrl: this.config.studioUrl ? `${this.config.studioUrl}/projects/${encodeURIComponent(r.slug)}/runs/${r.id}` : null,
      finishedAt: finishedAt.toISOString(),
    };
  }
}

@Controller('projects/:projectId/notifications')
export class NotificationsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
  ) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<NotificationsView> {
    const project = await findProject(this.db, ref, principal);
    if (!project.notifications) throw notSet(project.slug);
    return project.notifications;
  }

  @Put()
  @RequireAction('projects.update')
  async set(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(NotificationsBody)) body: NotificationsBody): Promise<NotificationsView> {
    const project = await findProject(this.db, ref, principal);
    const channels = body.channels.map(storedChannel);
    const names = [...new Set(channels.map(secretOf))].sort();
    const found = await this.secrets.resolve(names);
    const missing = names.filter((n) => !found[n]);
    if (missing.length > 0) {
      const first = missing[0] as string;
      throw new ApiError(
        409,
        'notification_secret_missing',
        `The secret${missing.length > 1 ? 's' : ''} ${missing.map((n) => `"${n}"`).join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set. ${this.secrets.missingHint(first)} A webhook secret holds the webhook's URL (Slack incoming webhook or Teams workflow); a Slack bot token secret holds the xoxb- token.`,
      );
    }
    const settings: NotificationSettings = {
      channels,
      rules: body.rules.map((r) => ({ channel: r.channel, when: r.when, environments: r.environments ?? [] })),
      since: project.notifications?.since ?? new Date().toISOString(),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ notifications: JSON.stringify(settings), updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, {
        action: 'project.notifications.set',
        targetType: 'project',
        targetId: project.id,
        details: { project: project.slug, channels: channels.map((c) => c.name), rules: settings.rules.length },
      });
    });
    return settings;
  }

  /**
   * Sends a test message to one channel straight away, not through the outbox, so a refusal is answered here:
   * 409 for a missing secret or a refusal (with what to fix), 502 when the service is busy or cannot be reached.
   */
  @Post('test')
  @HttpCode(200)
  @RequireAction('projects.update')
  async test(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(TestMessageBody)) body: TestMessageBody): Promise<{ channel: string; sent: true }> {
    const project = await findProject(this.db, ref, principal);
    if (!project.notifications) throw notSet(project.slug);
    const channel = project.notifications.channels.find((c) => c.name === body.channel);
    if (!channel) {
      throw new ApiError(404, 'channel_not_found', `Project "${project.slug}" has no notification channel "${body.channel}". Its channels are: ${project.notifications.channels.map((c) => c.name).join(', ')}.`);
    }
    const secret = secretOf(channel);
    const value = (await this.secrets.resolve([secret]))[secret];
    if (!value) throw new ApiError(409, 'notification_secret_missing', `The secret "${secret}" is not set. ${this.secrets.missingHint(secret)}`);
    const sentBy = principal.name ?? principal.actor.replace(/^user:/, '');
    const payload = { target: targetOf(channel), notice: testNotice(project, sentBy) };
    const ctx = { secret: async (name: string) => (name === secret ? value : undefined) };
    try {
      if (channel.type === 'teams') await notifyTeams(payload as Parameters<typeof notifyTeams>[0], ctx);
      else await notifySlack(payload as Parameters<typeof notifySlack>[0], ctx);
    } catch (err) {
      if (err instanceof SlackError || err instanceof TeamsError) {
        // Nothing is queued here, so a busy service is tried again by pressing the button again.
        const message = err.message.replace(/ (It|The message) is tried again later\./, ' Try again in a minute.');
        throw new ApiError(err.retry ? 502 : 409, err.retry ? 'notification_unreachable' : 'notification_refused', message);
      }
      throw err;
    }
    await writeAudit(this.db, principal, { action: 'project.notifications.test', targetType: 'project', targetId: project.id, details: { project: project.slug, channel: channel.name } });
    return { channel: channel.name, sent: true };
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    if (!project.notifications) throw notSet(project.slug);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ notifications: null, updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.notifications.remove', targetType: 'project', targetId: project.id, details: { project: project.slug } });
    });
  }
}

function notSet(slug: string): ApiError {
  return new ApiError(404, 'no_notifications', `Project "${slug}" has no notifications, so finished runs post no messages. Set them with PUT /v1/projects/${slug}/notifications.`);
}
