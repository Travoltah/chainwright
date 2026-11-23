import { EngineError } from '../errors.js';
import type { AdapterContext, ChannelAdapter, StepOutput } from './types.js';
import type { Step } from '@chainwright/flow-schema';

const REDACTED_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-api-key', 'proxy-authorization']);
const MAX_EVIDENCE_CHARS = 64_000;

/**
 * The API channel: sends one HTTP request and returns
 * { status, ok, headers, body, durationMs } as step data.
 * JSON responses are parsed; anything else stays as text.
 */
export class HttpAdapter implements ChannelAdapter {
  readonly channel = 'api' as const;

  constructor(private readonly fetchImpl: typeof fetch = globalThis.fetch) {}

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'api' || !step.request) {
      throw new EngineError('The API channel needs a request');
    }
    const { method, url, headers = {}, query, body } = step.request;

    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new EngineError(`"${url}" is not a full URL. Include http:// or https://`);
    }
    for (const [k, v] of Object.entries(query ?? {})) target.searchParams.set(k, String(v));

    const sendHeaders = new Headers(headers);
    let payload: string | undefined;
    if (body !== undefined && body !== null) {
      if (typeof body === 'string') {
        payload = body;
      } else {
        payload = JSON.stringify(body);
        if (!sendHeaders.has('content-type')) sendHeaders.set('content-type', 'application/json');
      }
    }

    const started = performance.now();
    const res = await this.fetchImpl(target, { method, headers: sendHeaders, body: payload, signal: ctx.signal });
    const text = await res.text();
    const durationMs = Math.round(performance.now() - started);

    let parsed: unknown = text;
    if ((res.headers.get('content-type') ?? '').includes('json') && text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        ctx.log('Response said it was JSON but could not be parsed; kept as text');
      }
    }

    const shownHeaders = [...sendHeaders.entries()].map(
      ([k, v]) => `${k}: ${REDACTED_HEADERS.has(k.toLowerCase()) ? '••••' : v}`,
    );

    return {
      data: {
        status: res.status,
        ok: res.ok,
        headers: Object.fromEntries(res.headers.entries()),
        body: parsed,
        durationMs,
      },
      text,
      evidence: [
        {
          kind: 'request',
          label: `${method} ${target.toString()}`,
          content: [`${method} ${target.toString()}`, ...shownHeaders, '', payload ?? ''].join('\n').trimEnd(),
        },
        {
          kind: 'response',
          label: `${res.status} ${res.statusText} in ${durationMs} ms`,
          content: text.length > MAX_EVIDENCE_CHARS ? `${text.slice(0, MAX_EVIDENCE_CHARS)}\n… (truncated)` : text,
          contentType: res.headers.get('content-type') ?? undefined,
        },
      ],
    };
  }
}
