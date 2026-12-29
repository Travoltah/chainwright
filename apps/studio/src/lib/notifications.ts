/**
 * A project's notifications in the studio (build plan 14.3, ADR 0051): the channels and rules in words, the add and
 * remove forms turned into the full PUT body the API takes, and the API's answers put next to the form's fields.
 */
import { noErrors, type FieldIssue, type FormErrors } from './forms.ts';

export type NotificationChannel =
  | { name: string; type: 'slack'; webhookSecret: string }
  | { name: string; type: 'slack'; tokenSecret: string; channel: string }
  | { name: string; type: 'teams'; webhookSecret: string };

export type NotifyWhen = 'failure' | 'recovery' | 'every_run';

export interface NotificationRule {
  channel: string;
  when: NotifyWhen;
  environments: string[];
}

/** As GET /v1/projects/:p/notifications returns it. Never a secret: only secret names. */
export interface NotificationsView {
  channels: NotificationChannel[];
  rules: NotificationRule[];
  since: string;
}

/** The body of PUT /v1/projects/:p/notifications. */
export interface NotificationsBody {
  channels: NotificationChannel[];
  rules: NotificationRule[];
}

export const WHEN_CHOICES: { value: NotifyWhen; label: string }[] = [
  { value: 'failure', label: 'When a run fails' },
  { value: 'recovery', label: 'When the tests pass again after a failure' },
  { value: 'every_run', label: 'After every run' },
];

export type ChannelKind = 'slack-webhook' | 'slack-bot' | 'teams';

export const KIND_CHOICES: { value: ChannelKind; label: string; secret: string }[] = [
  { value: 'slack-webhook', label: 'Slack, incoming webhook', secret: 'slack_webhook_url' },
  { value: 'slack-bot', label: 'Slack, bot token', secret: 'slack_bot_token' },
  { value: 'teams', label: 'Microsoft Teams, workflow webhook', secret: 'teams_webhook_url' },
];

/** What the add-channel form holds. */
export interface ChannelForm {
  name: string;
  kind: string;
  secret: string;
  slackChannel: string;
}

/** What the add-rule form holds; `environments` is comma-separated. */
export interface RuleForm {
  channel: string;
  when: string;
  environments: string;
}

const secretOf = (c: NotificationChannel): string => ('webhookSecret' in c ? c.webhookSecret : c.tokenSecret);

/** One line about where a channel posts: `Slack #payments with a bot token (secret slack_bot_token)`. */
export function channelText(c: NotificationChannel): string {
  if (c.type === 'teams') return `Microsoft Teams, through a workflow webhook (secret ${c.webhookSecret})`;
  if ('tokenSecret' in c) return `Slack ${c.channel}, with a bot token (secret ${c.tokenSecret})`;
  return `Slack, through an incoming webhook (secret ${c.webhookSecret})`;
}

/** One line about a rule: `When a run fails, in staging or production`. */
export function ruleText(r: NotificationRule): string {
  const when = WHEN_CHOICES.find((w) => w.value === r.when)?.label ?? r.when;
  return r.environments.length > 0 ? `${when}, in ${r.environments.join(' or ')}` : `${when}, in any environment`;
}

/** One sentence saying what happens to finished runs. */
export function notificationsText(view: NotificationsView | null | undefined): string {
  if (!view) return 'Off: finished runs post no messages.';
  if (view.rules.length === 0) return 'No rules yet, so finished runs post no messages. Add a rule to choose when a channel hears about a run.';
  const n = view.rules.length;
  return `${n} ${n === 1 ? 'rule posts' : 'rules post'} finished runs to ${new Set(view.rules.map((r) => r.channel)).size === 1 ? 'one channel' : 'the channels below'}; each run posts at most once to each channel.`;
}

const bodyOf = (view: NotificationsView | null | undefined): NotificationsBody => ({ channels: [...(view?.channels ?? [])], rules: [...(view?.rules ?? [])] });

/** The settings with one more channel, or the problems that stop the studio sending them. */
export function addChannel(view: NotificationsView | null | undefined, form: ChannelForm): { body?: NotificationsBody; errors: FormErrors } {
  const errors = noErrors();
  const name = form.name.trim().toLowerCase();
  const kind = KIND_CHOICES.find((k) => k.value === form.kind);
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) errors.fields['name'] = 'Use 1 to 40 lower-case letters, digits and dashes, starting with a letter, such as payments-alerts.';
  else if (view?.channels.some((c) => c.name === name)) errors.fields['name'] = `There is already a channel named "${name}". Choose another name.`;
  if (!kind) errors.fields['kind'] = 'Choose where the channel is.';
  const secret = form.secret.trim() || kind?.secret || '';
  if (!/^[a-z0-9_]+$/.test(secret)) errors.fields['secret'] = 'Use lower-case letters, digits and underscores, such as slack_webhook_url.';
  let slackChannel = form.slackChannel.trim();
  if (kind?.value === 'slack-bot') {
    if (slackChannel && !slackChannel.startsWith('#') && !/^[CGD][A-Z0-9]{6,20}$/.test(slackChannel)) slackChannel = `#${slackChannel}`;
    if (!/^(#[a-z0-9][a-z0-9._-]{0,79}|[CGD][A-Z0-9]{6,20})$/.test(slackChannel)) errors.fields['slackChannel'] = 'Enter the Slack channel the bot posts to, such as #payments-alerts.';
  }
  if (Object.keys(errors.fields).length > 0 || !kind) return { errors };
  const channel: NotificationChannel =
    kind.value === 'teams' ? { name, type: 'teams', webhookSecret: secret } : kind.value === 'slack-bot' ? { name, type: 'slack', tokenSecret: secret, channel: slackChannel } : { name, type: 'slack', webhookSecret: secret };
  const body = bodyOf(view);
  body.channels.push(channel);
  return { body, errors };
}

/** The settings without a channel and its rules; null when no channel is left, so the settings are removed. */
export function removeChannel(view: NotificationsView, name: string): NotificationsBody | null {
  const channels = view.channels.filter((c) => c.name !== name);
  if (channels.length === 0) return null;
  return { channels, rules: view.rules.filter((r) => r.channel !== name) };
}

/** The settings with one more rule, or the problems that stop the studio sending them. */
export function addRule(view: NotificationsView | null | undefined, form: RuleForm): { body?: NotificationsBody; errors: FormErrors } {
  const errors = noErrors();
  if (!view || view.channels.length === 0) {
    errors.general.push('Add a channel first, then choose when it hears about runs.');
    return { errors };
  }
  if (!view.channels.some((c) => c.name === form.channel)) errors.fields['channel'] = 'Choose one of the channels.';
  const when = WHEN_CHOICES.find((w) => w.value === form.when)?.value;
  if (!when) errors.fields['when'] = 'Choose when the channel hears about a run.';
  const environments = [...new Set(form.environments.split(/[\n,]/).map((e) => e.trim()).filter(Boolean))];
  if (environments.length > 20) errors.fields['environments'] = 'Name at most 20 environments.';
  if (Object.keys(errors.fields).length > 0 || !when) return { errors };
  const rule: NotificationRule = { channel: form.channel, when, environments };
  const same = (r: NotificationRule) => r.channel === rule.channel && r.when === rule.when && [...r.environments].sort().join(',') === [...rule.environments].sort().join(',');
  if (view.rules.some(same)) {
    errors.general.push('That rule is already there.');
    return { errors };
  }
  const body = bodyOf(view);
  body.rules.push(rule);
  return { body, errors };
}

/** The settings without the rule at `index`. */
export function removeRule(view: NotificationsView, index: number): NotificationsBody {
  return { channels: [...view.channels], rules: view.rules.filter((_, i) => i !== index) };
}

const FIELD_OF_KEY: Record<string, string> = { name: 'name', webhookSecret: 'secret', tokenSecret: 'secret', channel: 'slackChannel', when: 'when', environments: 'environments' };

/**
 * Puts the API's answers next to the form's fields. `form` says which form asked: a channel's fields come from
 * `channels.N.<key>`, a rule's from `rules.N.<key>`; a missing secret belongs to the secret field.
 */
export function notificationErrors(status: number, body: unknown, form: 'channel' | 'rule' | 'test'): FormErrors {
  const error = (body as { error?: { code?: string; message?: string; details?: { issues?: FieldIssue[] } } }).error;
  const out = noErrors();
  const issues = error?.details?.issues;
  if (status === 400 && Array.isArray(issues) && issues.length > 0) {
    for (const issue of issues) {
      const [list, , key] = issue.field.split('.');
      const field = (form === 'channel' && list === 'channels') || (form === 'rule' && list === 'rules') ? (key === 'channel' && form === 'rule' ? 'channel' : FIELD_OF_KEY[key ?? '']) : undefined;
      if (field) out.fields[field] = issue.message;
      else out.general.push(issue.message);
    }
    return out;
  }
  const message = error?.message ?? `The API answered ${status}. Try again.`;
  if (form === 'channel' && error?.code === 'notification_secret_missing') out.fields['secret'] = message;
  else out.general.push(message);
  return out;
}

export { secretOf as channelSecret };
