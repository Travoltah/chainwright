/**
 * The gateway's HTTP API (ADR 0021, ADR 0023):
 *   GET  /health        no token; `{ "status": "ok" }`
 *   POST /v1/complete   an LlmRequest in, an LlmResponse out, routed by its task
 * Errors are `{ "error": { "code", "message" } }`; provider errors keep their LlmError code.
 *
 * A call is for a project: the one its project token belongs to, or the one the shared token names in
 * X-Chainwright-Project. Order per call: redact, cache, budget, provider, then count, audit and log.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EFFORTS, LlmError, type LlmErrorCode, type LlmRequest, type LlmResponse } from '@chainwright/llm';
import { z } from 'zod';
import { auditRequest, type AuditEntry, type AuditLog } from './audit.js';
import { NO_PROJECT, type Budgets } from './budgets.js';
import type { ResponseCache } from './cache.js';
import { PROJECT_PATTERN, type Routing } from './config.js';
import type { Redactor } from './redaction/redactor.js';

/** Largest request body accepted. API definitions sent for grounding can be large. */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** The header a caller names its project in. */
export const PROJECT_HEADER = 'x-chainwright-project';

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

/** Where an error leaves the caller. Rate limits and budgets keep 429 so callers know to wait. */
const STATUS_OF: Record<LlmErrorCode, number> = {
  no_credentials: 502,
  auth: 502,
  permission: 502,
  not_found: 502,
  rate_limit: 429,
  bad_request: 502,
  connection: 502,
  provider: 502,
  budget_reached: 429,
};

/** Credential problems are fixed on the gateway, not by the caller. */
const GATEWAY_SIDE: LlmErrorCode[] = ['no_credentials', 'auth', 'permission'];

export interface CallLog {
  id: string;
  project: string;
  task: string;
  provider?: string;
  model?: string;
  status: number;
  inputTokens?: number;
  outputTokens?: number;
  ms: number;
  /** Answered from the response cache, with no provider call. */
  cached?: boolean;
  error?: string;
  /** Distinct values replaced, per kind. */
  redacted?: Record<string, number>;
}

export interface GatewayOptions {
  token: string;
  routing: Routing;
  /** Project tokens: token → project slug. A call with one of these counts against that project only. */
  projectTokens?: Map<string, string>;
  /** Replaces PII before the provider sees a request (ADR 0022). Without it nothing is redacted. */
  redactor?: Redactor;
  /** Token budgets per project. Without it nothing is limited. */
  budgets?: Budgets;
  /** Records each call (redacted). Without it there is no audit log. */
  audit?: AuditLog;
  /** Reuses answers to identical requests. Without it every call goes to the provider. */
  cache?: ResponseCache;
  /** One entry per call; default prints a line. Prompts and answers are never logged. */
  log?: (entry: CallLog) => void;
  /** The clock (tests). */
  now?: () => Date;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  send(res, status, { error: { code, message } }, headers);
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
  const project = e.project === NO_PROJECT ? '' : ` project=${e.project}`;
  console.log(
    `${e.task}${who} ${e.status}${tokens} ${e.ms} ms${e.cached ? ' cached' : ''}${project}${redacted}${e.error ? ` ${e.error}` : ''} id=${e.id}`,
  );
}

export function createGateway(options: GatewayOptions): Server {
  const expected = digest(options.token);
  const projectDigests = [...(options.projectTokens ?? new Map<string, string>())].map(([t, p]) => [digest(t), p] as const);
  const log = options.log ?? defaultLog;
  const now = options.now ?? (() => new Date());

  /** The project a token is for: undefined for the shared token, a slug for a project token, null for neither. */
  const identify = (given: string): string | undefined | null => {
    if (!given) return null;
    const d = digest(given);
    let match: string | undefined | null = null;
    if (timingSafeEqual(d, expected)) match = undefined;
    for (const [pd, project] of projectDigests) if (timingSafeEqual(d, pd)) match = project;
    return match;
  };

  return createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET /health.');
      return send(res, 200, { status: 'ok' });
    }
    if (path !== '/v1/complete') return fail(res, 404, 'not_found', `No route ${req.method} ${path}. The gateway serves POST /v1/complete and GET /health.`);
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', 'Use POST /v1/complete.');

    const header = req.headers.authorization ?? '';
    const tokenProject = identify(header.startsWith('Bearer ') ? header.slice(7).trim() : '');
    if (tokenProject === null) {
      return fail(res, 401, 'unauthorized', 'Missing or wrong gateway token. Send Authorization: Bearer <CW_GATEWAY_TOKEN> or your project token.');
    }
    const named = (req.headers[PROJECT_HEADER] as string | undefined)?.trim() || undefined;
    if (named !== undefined && !PROJECT_PATTERN.test(named)) {
      return fail(res, 400, 'invalid_request', `"${named}" is not a project slug. Use letters, digits, ".", "_" and "-", up to 64 characters.`);
    }
    if (tokenProject !== undefined && named !== undefined && named !== tokenProject) {
      return fail(res, 403, 'wrong_project', `This token belongs to project ${tokenProject}, so it cannot make calls for ${named}. Use ${named}'s own token.`);
    }
    const project = tokenProject ?? named ?? NO_PROJECT;

    const id = randomUUID();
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
    const sent = redacted?.request ?? request;
    const counts = redacted?.counts ?? {};
    // Values go back into the text the caller reads; `replay` keeps the placeholders the provider saw.
    const restore = (answer: LlmResponse): LlmResponse =>
      redacted ? { ...answer, text: redacted.restore(answer.text, request.json !== undefined) } : answer;

    /** Audit (awaited, so the record exists before the caller hears back), then the call log. */
    const finish = async (entry: Omit<AuditEntry, 'time' | 'id' | 'project' | 'task' | 'ms' | 'request' | 'redacted'>, reply?: LlmResponse): Promise<void> => {
      const base = { id, project, task: request.task, ms: Date.now() - started, redacted: counts, ...entry };
      if (options.audit) {
        await options
          .audit.write({
            time: now().toISOString(),
            ...base,
            request: auditRequest(sent),
            ...(reply ? { reply: { text: reply.text, stop: reply.stop } } : {}),
          })
          .catch((e: Error) => console.error(`Could not write the audit log in ${options.audit?.dir}: ${e.message}`));
      }
      log(base);
    };
    const headers = { 'x-request-id': id };

    const noCache = /no-cache|no-store/i.test(req.headers['cache-control'] ?? '');
    const cacheKey = options.cache && !noCache ? options.cache.key(project, client, sent) : undefined;
    const hit = cacheKey !== undefined ? options.cache?.get(cacheKey) : undefined;
    if (hit) {
      await finish({ provider: hit.provider, model: hit.model, status: 200, inputTokens: 0, outputTokens: 0, cached: true }, hit);
      return send(res, 200, restore(hit), { ...headers, 'x-cw-cache': 'hit' });
    }

    const refusal = options.budgets?.check(project, now());
    if (refusal) {
      await finish({ provider: client.provider, model: client.model, status: 429, error: 'budget_reached' });
      return fail(res, 429, 'budget_reached', refusal.message, { ...headers, 'retry-after': String(refusal.retryAfter) });
    }

    try {
      const answer = await client.complete(sent);
      await options.budgets
        ?.record(project, answer.usage.inputTokens + answer.usage.outputTokens, now())
        .catch((e: Error) => console.error(`Could not save budget usage: ${e.message}`));
      if (cacheKey !== undefined) options.cache?.set(cacheKey, answer);
      await finish(
        { provider: answer.provider, model: answer.model, status: 200, inputTokens: answer.usage.inputTokens, outputTokens: answer.usage.outputTokens },
        answer,
      );
      send(res, 200, restore(answer), options.cache ? { ...headers, 'x-cw-cache': 'miss' } : headers);
    } catch (e) {
      const code: LlmErrorCode = e instanceof LlmError ? e.code : 'provider';
      const base = e instanceof Error ? e.message : String(e);
      const message = GATEWAY_SIDE.includes(code) ? `${base} This is set on the LLM gateway, not on your machine.` : base;
      const status = STATUS_OF[code];
      await finish({ provider: client.provider, model: client.model, status, error: code });
      fail(res, status, code, message, headers);
    }
  });
}
