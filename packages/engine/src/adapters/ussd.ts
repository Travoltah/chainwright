/**
 * The USSD channel (ADR 0044): Chainwright plays the mobile network and the USSD gateway. For a `ussd` step it opens
 * a session with the USSD application named in the environment's `ussd:` section, sends each reply in turn and reads
 * each screen.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DURATION_PATTERN, parseDuration, type Step } from '@chainwright/flow-schema';
import { EngineError, StepError } from '../errors.js';
import type { AdapterContext, ChannelAdapter, Evidence, StepOutput } from './types.js';

const Text = z.union([z.string().min(1), z.number()]).transform(String);

const UssdConfigSchema = z.strictObject({
  /** The USSD application's callback address. */
  url: z.string().url('Use the full address of the USSD application, for example http://ussd.test.internal/ussd'),
  /** How Chainwright talks to the application. Only the CON/END HTTP callback is built. */
  protocol: z.enum(['callback']).default('callback'),
  /** The code dialled when a step's session is not set, such as "*123#". */
  serviceCode: Text.optional(),
  /** The phone number dialling, when a step does not name one. */
  msisdn: Text.optional(),
  /** Sent as networkCode when set. */
  networkCode: Text.optional(),
  /** The longest wait for one screen. */
  screenTimeout: z.string().regex(DURATION_PATTERN, 'Use a duration such as 500ms, 10s or 1m').default('10s'),
});

export type UssdConfig = z.output<typeof UssdConfigSchema>;

/** Validates the `ussd:` section of an environment file. Undefined when the file has none. */
export function parseUssdConfig(raw: unknown): UssdConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = UssdConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `.${first.path.map(String).join('.')}` : '';
    throw new EngineError(`ussd${where}: ${first?.message ?? 'invalid settings'}`);
  }
  return parsed.data;
}

/** One request to the USSD application: the session so far. */
export interface UssdRequest {
  url: string;
  sessionId: string;
  serviceCode: string;
  msisdn: string;
  networkCode?: string;
  /** Every reply sent so far, in order; empty when dialling. */
  replies: string[];
}

export interface UssdAnswer {
  screen: string;
  /** True when the application closed the session. */
  ended: boolean;
}

/** How Chainwright talks to a USSD application. Each protocol is one entry, chosen with ussd.protocol. */
export interface UssdProtocol {
  send(request: UssdRequest, signal: AbortSignal): Promise<UssdAnswer>;
}

/**
 * The content type of a USSD session transcript. Its lines are "Dial <code> from <number> (session <id>)", "> <reply>",
 * the screen's lines indented by two spaces, a blank line between screens, and "(session ended)", "(no screen)" or
 * "(error)". The control plane keeps it inline and the studio shows it as a conversation.
 */
export const USSD_SESSION_TYPE = 'text/x-ussd-session';

const MAX_QUOTE = 200;
const quote = (text: string): string => JSON.stringify(text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE)}…` : text);

/**
 * The CON/END HTTP callback most aggregators use: a form POST per screen with sessionId, serviceCode, phoneNumber,
 * networkCode and text (every reply so far joined by "*"), answered by "CON <screen>" or "END <screen>".
 */
export function callbackProtocol(fetchImpl: typeof fetch = globalThis.fetch): UssdProtocol {
  return {
    async send(request, signal) {
      const form = new URLSearchParams({
        sessionId: request.sessionId,
        serviceCode: request.serviceCode,
        phoneNumber: request.msisdn,
        text: request.replies.join('*'),
      });
      if (request.networkCode) form.set('networkCode', request.networkCode);
      const res = await fetchImpl(request.url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/plain' },
        body: form,
        signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new EngineError(`The USSD application answered ${res.status} ${res.statusText}: ${quote(text)}`);
      }
      const match = /^(CON|END)(?:\s|$)([\s\S]*)$/.exec(text.trimStart());
      if (!match) {
        throw new EngineError(
          `The USSD application's answer does not start with CON or END, so it is not a USSD screen: ${quote(text)}. Check ussd.url points at the USSD callback.`,
        );
      }
      return { ended: match[1] === 'END', screen: (match[2] ?? '').trimEnd() };
    },
  };
}

export interface UssdScreen {
  /** What was sent before this screen; empty for the first. */
  reply: string;
  screen: string;
}

/** The USSD channel adapter. */
export class UssdAdapter implements ChannelAdapter {
  readonly channel = 'ussd' as const;
  private readonly protocols: Record<UssdConfig['protocol'], UssdProtocol>;

  constructor(
    private readonly config: UssdConfig | undefined,
    fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.protocols = { callback: callbackProtocol(fetchImpl) };
  }

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'ussd') throw new EngineError('The USSD channel needs a ussd step');
    const config = this.config;
    if (!config) {
      throw new EngineError(
        'USSD steps need a ussd: section in the environment, with the USSD application\'s address, for example ussd: { url: "http://ussd.test.internal/ussd", serviceCode: "*123#" }.',
      );
    }
    const serviceCode = step.session ?? config.serviceCode;
    if (!serviceCode) throw new EngineError('No code to dial. Set session: "*123#" on the step, or ussd.serviceCode in the environment.');
    const msisdn = step.msisdn ?? config.msisdn;
    if (!msisdn) throw new EngineError('No phone number to dial from. Set msisdn on the step (for example "${data.msisdn}"), or ussd.msisdn in the environment.');

    const protocol = this.protocols[config.protocol];
    const screenTimeoutMs = parseDuration(config.screenTimeout);
    const replies = step.inputs ?? [];
    const sessionId = `cw-${randomUUID()}`;
    const screens: UssdScreen[] = [];
    const transcript = [`Dial ${serviceCode} from ${msisdn} (session ${sessionId})`];
    const evidence = (): Evidence[] => [
      { kind: 'transcript', label: `USSD session ${serviceCode}`, content: transcript.join('\n'), contentType: USSD_SESSION_TYPE },
    ];
    const started = performance.now();
    let ended = false;

    for (let sent = 0; sent <= replies.length; sent++) {
      const reply = sent === 0 ? '' : (replies[sent - 1] ?? '');
      if (sent > 0) transcript.push(`> ${reply}`);
      const waiting = sent === 0 ? `dialling ${serviceCode}` : `reply ${sent} of ${replies.length}`;
      let answer: UssdAnswer;
      try {
        answer = await protocol.send(
          { url: config.url, sessionId, serviceCode, msisdn, networkCode: config.networkCode, replies: replies.slice(0, sent) },
          AbortSignal.any([ctx.signal, AbortSignal.timeout(screenTimeoutMs)]),
        );
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        const timedOut = e instanceof Error && e.name === 'TimeoutError';
        const message = timedOut
          ? `No screen came back within ${config.screenTimeout} after ${waiting} (ussd.screenTimeout).`
          : e instanceof EngineError
            ? e.message
            : `Could not reach the USSD application at ${config.url} after ${waiting}: ${(e as Error).message}`;
        transcript.push(`(${timedOut ? 'no screen' : 'error'})`);
        throw new StepError(message, { evidence: evidence() });
      }
      screens.push({ reply, screen: answer.screen });
      transcript.push(...answer.screen.split(/\r?\n/).map((l) => `  ${l}`), answer.ended ? '(session ended)' : '');
      if (answer.ended) {
        ended = true;
        if (sent < replies.length) {
          const after = sent === 0 ? 'dialling' : `reply ${sent} of ${replies.length}`;
          throw new StepError(`The session ended after ${after}. Last screen: ${quote(answer.screen)}`, {
            evidence: evidence(),
            failed: true,
          });
        }
        break;
      }
    }

    const finalScreen = screens.at(-1)?.screen ?? '';
    return {
      data: { screens, finalScreen, ended, sessionId, durationMs: Math.round(performance.now() - started) },
      text: finalScreen,
      evidence: [
        {
          kind: 'transcript',
          label: `USSD session ${serviceCode}`,
          content: transcript.filter((l, i, all) => l !== '' || i < all.length - 1).join('\n'),
          contentType: USSD_SESSION_TYPE,
        },
      ],
    };
  }
}
