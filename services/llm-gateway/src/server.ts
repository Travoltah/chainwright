/**
 * The gateway's HTTP API (ADR 0021):
 *   GET  /health        no token; `{ "status": "ok" }`
 *   POST /v1/complete   an LlmRequest in, an LlmResponse out, routed by its task
 * Errors are `{ "error": { "code", "message" } }`; provider errors keep their LlmError code.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EFFORTS, LlmError, type LlmErrorCode, type LlmRequest } from '@chainwright/llm';
import { z } from 'zod';
import type { Routing } from './config.js';
import type { Redactor } from './redaction/redactor.js';

/** Largest request body accepted. API definitions sent for grounding can be large. */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

const RequestSchema = z
  .object({
    task: z.enum(['author', 'heal', 'triage']),
    system: z.string(),
    messages: z
      .array(
        z.discriminatedUnion('role', [
          z.object({ role: z.literal('user'), content: z.string() }).strict(),
          z.object({ role: z.literal('assistant'), content: z.string(), replay: z.unknown().optional() }).strict(),
        ]),
      )
      .min(1),
    json: z.object({ name: z.string().min(1), schema: z.record(z.string(), z.unknown()) }).strict().optional(),
    maxTokens: z.number().int().positive().max(128_000).optional(),
    effort: z.enum(EFFORTS as [string, ...string[]]).optional(),
  })
  .strict();

/** Where a provider error leaves the caller. Rate limits keep their status so callers can wait and retry. */
const STATUS_OF: Record<LlmErrorCode, number> = {
  no_credentials: 502,
  auth: 502,
  permission: 502,
  not_found: 502,
  rate_limit: 429,
  bad_request: 502,
  connection: 502,
  provider: 502,
};

/** Credential problems are fixed on the gateway, not by the caller. */
const GATEWAY_SIDE: LlmErrorCode[] = ['no_credentials', 'auth', 'permission'];

export interface CallLog {
  task: string;
  provider?: string;
  model?: string;
  status: number;
  inputTokens?: number;
  outputTokens?: number;
  ms: number;
  error?: string;
  /** Distinct values replaced, per kind. */
  redacted?: Record<string, number>;
}

export interface GatewayOptions {
  token: string;
  routing: Routing;
  /** Replaces PII before the provider sees a request (ADR 0022). Without it nothing is redacted. */
  redactor?: Redactor;
  /** One entry per call; default prints a line. Prompts and answers are never logged. */
  log?: (entry: CallLog) => void;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { error: { code, message } });
}

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function defaultLog(e: CallLog): void {
  const tokens = e.inputTokens !== undefined ? ` in=${e.inputTokens} out=${e.outputTokens ?? 0}` : '';
  const who = e.provider ? ` ${e.provider} ${e.model ?? ''}`.trimEnd() : '';
  const kinds = Object.entries(e.redacted ?? {});
  const redacted = kinds.length > 0 ? ` redacted=${kinds.map(([k, n]) => `${k}:${n}`).join(',')}` : '';
  console.log(`${e.task}${who} ${e.status}${tokens} ${e.ms} ms${redacted}${e.error ? ` ${e.error}` : ''}`);
}

export function createGateway(options: GatewayOptions): Server {
  const expected = digest(options.token);
  const log = options.log ?? defaultLog;

  return createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET /health.');
      return send(res, 200, { status: 'ok' });
    }
    if (path !== '/v1/complete') return fail(res, 404, 'not_found', `No route ${req.method} ${path}. The gateway serves POST /v1/complete and GET /health.`);
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', 'Use POST /v1/complete.');

    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!given || !timingSafeEqual(digest(given), expected)) {
      return fail(res, 401, 'unauthorized', 'Missing or wrong gateway token. Send Authorization: Bearer <CW_GATEWAY_TOKEN>.');
    }

    const started = Date.now();
    let request: LlmRequest;
    try {
      const parsed = RequestSchema.safeParse(JSON.parse(await readBody(req)));
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message.replace(/\.$/, '')}`);
        return fail(res, 400, 'invalid_request', `The request is not a valid LLM request: ${problems.join('; ')}.`);
      }
      request = parsed.data as LlmRequest;
    } catch (e) {
      if (e instanceof BodyTooLarge) return fail(res, 413, 'too_large', `The request is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB. Send less grounding data.`);
      return fail(res, 400, 'invalid_request', 'The request body is not JSON.');
    }

    const client = options.routing.clientFor(request.task);
    const redacted = options.redactor?.redact(request);
    const counts = redacted?.counts ?? {};
    try {
      const answer = await client.complete(redacted?.request ?? request);
      // Values go back into the text the caller reads; `replay` keeps the placeholders the provider saw.
      const response = redacted ? { ...answer, text: redacted.restore(answer.text, request.json !== undefined) } : answer;
      log({
        task: request.task,
        provider: response.provider,
        model: response.model,
        status: 200,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        ms: Date.now() - started,
        redacted: counts,
      });
      send(res, 200, response);
    } catch (e) {
      const code: LlmErrorCode = e instanceof LlmError ? e.code : 'provider';
      const base = e instanceof Error ? e.message : String(e);
      const message = GATEWAY_SIDE.includes(code) ? `${base} This is set on the LLM gateway, not on your machine.` : base;
      const status = STATUS_OF[code];
      log({ task: request.task, provider: client.provider, model: client.model, status, ms: Date.now() - started, error: code, redacted: counts });
      fail(res, status, code, message);
    }
  });
}
