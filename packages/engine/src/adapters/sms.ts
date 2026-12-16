/**
 * The SMS channel (ADR 0045). An `sms` step waits for a message in an SMS inbox, today Telco Sim's: the system under
 * test sends its SMS to Telco Sim, and the adapter polls the inbox until a message to `waitFor.to` arrives that
 * matches `from` and `contains`, or the wait runs out. Only messages that arrived after the run started count, and a
 * message an earlier SMS step of the same run already matched is skipped, so two waits never take the same message.
 */
import { z } from 'zod';
import { DURATION_PATTERN, parseDuration, type Step } from '@chainwright/flow-schema';
import { EngineError, StepError, WaitAgain } from '../errors.js';
import type { AdapterContext, ChannelAdapter, Evidence, StepOutput } from './types.js';

const SmsConfigSchema = z.strictObject({
  /** The inbox's address, such as http://telco-sim:8072. */
  inbox: z.string().url('Use the full address of the SMS inbox, for example http://telco-sim:8072'),
  /** How the inbox is read. Only Telco Sim's inbox API is built. */
  protocol: z.enum(['telco-sim']).default('telco-sim'),
  /** The name of the secret holding the inbox token. */
  tokenSecret: z.string().min(1).optional(),
  /** How often to look while waiting. */
  pollInterval: z.string().regex(DURATION_PATTERN, 'Use a duration such as 500ms, 1s or 5s').default('1s'),
});

export type SmsConfig = z.output<typeof SmsConfigSchema>;

/** Validates the `sms:` section of an environment file. Undefined when the file has none. */
export function parseSmsConfig(raw: unknown): SmsConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = SmsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `.${first.path.map(String).join('.')}` : '';
    throw new EngineError(`sms${where}: ${first?.message ?? 'invalid settings'}`);
  }
  return parsed.data;
}

/** The default wait when a step sets no `waitFor.timeout`. */
export const DEFAULT_SMS_WAIT = '30s';

/**
 * In orchestrated runs, a wait with more than this left is split: the adapter checks for `SMS_CHECK_WINDOW_MS`, then
 * hands back (`WaitAgain`) and the orchestrator waits `SMS_RESUME_MS` in a durable timer before the next check.
 */
export const LONG_SMS_WAIT_MS = 30_000;
export const SMS_CHECK_WINDOW_MS = 5_000;
export const SMS_RESUME_MS = 10_000;

/** One message in the inbox. */
export interface SmsMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  /** ISO time the inbox received it. */
  receivedAt: string;
}

export interface SmsInboxQuery {
  to: string;
  /** Only messages from this time on (milliseconds, on this machine's clock). */
  since?: number;
  limit: number;
}

/** How the adapter reads an inbox. Each protocol is one entry, chosen with sms.protocol. */
export interface SmsInbox {
  /** Messages to `to`, newest first. */
  list(query: SmsInboxQuery, signal: AbortSignal): Promise<SmsMessage[]>;
}

const MAX_QUOTE = 200;
const quote = (text: string): string => JSON.stringify(text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE)}…` : text);

/**
 * Telco Sim's inbox API: `GET /api/messages?to=&since=&now=&limit=` with a bearer token. `now` is this machine's
 * clock, so Telco Sim can move `since` onto its own clock.
 */
export function telcoSimInbox(baseUrl: string, token: string | undefined, fetchImpl: typeof fetch = globalThis.fetch): SmsInbox {
  return {
    async list(query, signal) {
      const url = new URL('/api/messages', baseUrl);
      url.searchParams.set('to', query.to);
      url.searchParams.set('limit', String(query.limit));
      if (query.since !== undefined) {
        url.searchParams.set('since', new Date(query.since).toISOString());
        url.searchParams.set('now', new Date().toISOString());
      }
      let res: Response;
      try {
        res = await fetchImpl(url, { headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal });
      } catch (e) {
        if (signal.aborted) throw signal.reason;
        throw new EngineError(`Could not reach the SMS inbox at ${baseUrl}: ${(e as Error).message}. Check sms.inbox and that Telco Sim is running.`);
      }
      const text = await res.text();
      if (res.status === 401) {
        throw new EngineError('The SMS inbox refused the token. Check the secret named in sms.tokenSecret (the inbox token, telco_sim_token for Telco Sim).');
      }
      if (!res.ok) throw new EngineError(`The SMS inbox answered ${res.status} ${res.statusText}: ${quote(text)}`);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      const messages = (body as { messages?: unknown } | undefined)?.messages;
      if (!Array.isArray(messages)) {
        throw new EngineError(`The SMS inbox's answer has no messages list, so it is not Telco Sim's inbox API: ${quote(text)}. Check sms.inbox.`);
      }
      return messages as SmsMessage[];
    },
  };
}

/** A phone number or sender id as matching compares it: no spaces, dashes or leading +. */
function sameAddress(s: string): string {
  return s.replace(/[\s-]/g, '').replace(/^\+/, '').toLowerCase();
}

/** A message as evidence text: "From:", "To:", "Received:" lines, a blank line, then the text. */
function describe(m: SmsMessage): string {
  return `From: ${m.from}\nTo: ${m.to}\nReceived: ${m.receivedAt}\n\n${m.text}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** How many recent messages a timeout shows as evidence. */
const RECENT = 5;

/** The SMS channel adapter. */
export class SmsAdapter implements ChannelAdapter {
  readonly channel = 'sms' as const;

  constructor(
    private readonly config: SmsConfig | undefined,
    private readonly secrets: Record<string, string> = {},
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'sms' || !step.waitFor) throw new EngineError('The SMS channel needs an sms step with a waitFor block');
    const config = this.config;
    if (!config) {
      throw new EngineError('SMS steps need an sms: section in the environment, with the inbox to read, for example sms: { inbox: "http://telco-sim:8072", tokenSecret: telco_sim_token }.');
    }
    let token: string | undefined;
    if (config.tokenSecret) {
      token = this.secrets[config.tokenSecret];
      if (token === undefined) {
        throw new EngineError(`sms.tokenSecret names the secret "${config.tokenSecret}", which is not set. Add it (for the CLI: CW_SECRET_${config.tokenSecret.toUpperCase()}).`);
      }
    }
    const inbox = telcoSimInbox(config.inbox, token, this.fetchImpl);
    const { to, from, contains } = step.waitFor;
    const waitMs = parseDuration(step.waitFor.timeout ?? DEFAULT_SMS_WAIT);
    const pollMs = parseDuration(config.pollInterval);
    const now = Date.now();
    const since = ctx.runStartedAt ?? now;
    // A continued wait keeps the deadline its first check set.
    const deadline = ctx.waitUntil ?? now + waitMs;
    const attemptStarted = deadline - waitMs;
    // Long waits in orchestrated runs check briefly, then continue later in a durable timer.
    const handBack = ctx.durable === true && deadline - now > LONG_SMS_WAIT_MS;
    const checkUntil = handBack ? now + SMS_CHECK_WINDOW_MS : deadline;
    // Messages earlier SMS steps of this run matched, kept in the run's memory so they carry across workers.
    const memory = ctx.memory ?? {};
    const taken = new Set(Array.isArray(memory.taken) ? (memory.taken as string[]) : []);
    const matches = (m: SmsMessage): boolean =>
      !taken.has(m.id) &&
      sameAddress(m.to) === sameAddress(to) &&
      (from === undefined || sameAddress(m.from) === sameAddress(from)) &&
      (contains === undefined || m.text.includes(contains));

    let checks = 0;
    for (;;) {
      checks++;
      const messages = await inbox.list({ to, since, limit: 100 }, ctx.signal);
      // Newest first: the earliest match is the one the step was waiting for.
      const found = [...messages].reverse().find(matches);
      if (found) {
        ctx.log(`Found the SMS after ${checks} check(s) of ${config.inbox}.`);
        memory.taken = [...taken, found.id];
        return {
          data: { id: found.id, text: found.text, from: found.from, to: found.to, receivedAt: found.receivedAt, waitedMs: Date.now() - attemptStarted },
          text: found.text,
          evidence: [{ kind: 'message', label: 'SMS received', content: describe(found), contentType: 'text/plain' }],
        };
      }
      const left = checkUntil - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(pollMs, left), ctx.signal);
    }
    if (handBack) {
      ctx.log(`No match yet after ${checks} check(s); looking again in ${SMS_RESUME_MS / 1000}s (waiting until ${new Date(deadline).toISOString()}).`);
      throw new WaitAgain(deadline, SMS_RESUME_MS, 'Still waiting for the SMS');
    }

    const recent = await inbox.list({ to, limit: RECENT }, ctx.signal).catch(() => [] as SmsMessage[]);
    const what = [from ? `from ${from}` : '', contains !== undefined ? `containing ${JSON.stringify(contains)}` : ''].filter(Boolean).join(' ');
    const evidence: Evidence[] = [
      {
        kind: 'message',
        label: `Latest SMS to ${to}`,
        content: recent.length
          ? recent.map(describe).join('\n\n---\n\n')
          : `No SMS to ${to} is in the inbox at all. Check that the system under test sends its SMS to ${config.inbox}.`,
        contentType: 'text/plain',
      },
    ];
    throw new StepError(`No SMS to ${to}${what ? ` ${what}` : ''} arrived within ${step.waitFor.timeout ?? DEFAULT_SMS_WAIT}.`, { failed: true, evidence });
  }
}
