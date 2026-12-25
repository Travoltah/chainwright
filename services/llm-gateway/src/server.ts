/**
 * The gateway's HTTP API (ADR 0021, ADR 0023):
 *   GET  /health        no token; `{ "status": "ok" }`
 *   POST /v1/complete   an LlmRequest in, an LlmResponse out, routed by its task
 *   POST /v1/embed      an EmbedRequest in, an EmbedResponse out, from the `embed:` model (ADR 0048)
 * Errors are `{ "error": { "code", "message" } }`; provider errors keep their LlmError code.
 *
 * A call is for a project: the one its project token belongs to, or the one the shared token names in
 * X-Chainwright-Project. Order per call: redact, cache, budget, provider, then count, audit and log.
 *
 * Dashboard (ADR 0024), shared token only:
 *   GET  /dashboard              the page (no token needed to load it; it asks for one)
 *   GET  /v1/admin/models        the model catalogue and the model each route uses
 *   PUT  /v1/admin/routes/:route `{ "model": "<name>" | null }` changes a route
 *   GET  /v1/admin/usage?view=   tokens, remaining budget and cost for today, month or 30d
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  EFFORTS,
  LlmError,
  MAX_EMBED_INPUT_CHARS,
  MAX_EMBED_INPUTS,
  type EmbedRequest,
  type Embedder,
  type LlmErrorCode,
  type LlmRequest,
  type LlmResponse,
} from '@chainwright/llm';
import { z } from 'zod';
import { auditRequest, type AuditEntry, type AuditLog } from './audit.js';
import { NO_PROJECT, type Budgets } from './budgets.js';
import type { ResponseCache } from './cache.js';
import { PROJECT_PATTERN, ROUTE_NAMES, type RouteName } from './config.js';
import { dashboardCsp, dashboardHtml } from './dashboard.js';
import type { Ledger } from './ledger.js';
import { costOf, isModelRouting, ModelChoiceError, type Routing } from './models.js';
import type { Redactor } from './redaction/redactor.js';
import { usageReport, USAGE_VIEWS, type UsageView } from './report.js';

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

const EmbedSchema = z
  .object({
    task: z.enum(['author', 'heal', 'triage']),
    inputs: z.array(z.string().max(MAX_EMBED_INPUT_CHARS)).min(1).max(MAX_EMBED_INPUTS),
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
  not_configured: 404,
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
  /** The catalogue name of the model, when routing knows it. */
  modelName?: string;
  /** US dollars, when the model has a price. */
  cost?: number;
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
  /** Tokens and cost per day, project and model, for the dashboard. Without it usage is not reported. */
  ledger?: Ledger;
  /** The embedding model for /v1/embed (the gateway file's `embed:`). Without it, embed calls get 404 embed_not_configured. */
  embed?: { client: Embedder; price?: { input: number } };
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

  /** The dashboard's API: shared token only, because it changes routes and shows every project. */
  const admin = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const header = req.headers.authorization ?? '';
    const who = identify(header.startsWith('Bearer ') ? header.slice(7).trim() : '');
    if (who === null) return fail(res, 401, 'unauthorized', 'Missing or wrong gateway token. Send Authorization: Bearer <CW_GATEWAY_TOKEN>.');
    if (who !== undefined) return fail(res, 403, 'admin_only', `A project token (${who}) cannot open the dashboard. Use the shared CW_GATEWAY_TOKEN.`);
    const routing = options.routing;

    if (path === '/v1/admin/models') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET /v1/admin/models.');
      if (!isModelRouting(routing)) return fail(res, 404, 'not_available', 'This gateway was started without a model catalogue.');
      return send(res, 200, { models: routing.models(), routes: routing.routes() });
    }

    const routeMatch = /^\/v1\/admin\/routes\/([a-z]+)$/.exec(path);
    if (routeMatch) {
      if (req.method !== 'PUT') return fail(res, 405, 'method_not_allowed', 'Use PUT /v1/admin/routes/<route> with { "model": "<name>" }.');
      if (!isModelRouting(routing)) return fail(res, 404, 'not_available', 'This gateway was started without a model catalogue.');
      const route = routeMatch[1] as RouteName;
      let model: unknown;
      try {
        model = (JSON.parse(await readBody(req)) as { model?: unknown }).model;
      } catch {
        return fail(res, 400, 'invalid_request', 'Send JSON such as { "model": "nvidia-nemotron-3.5-super" }, or { "model": null } to use the default.');
      }
      if (model !== null && typeof model !== 'string') {
        return fail(res, 400, 'invalid_request', 'Send JSON such as { "model": "nvidia-nemotron-3.5-super" }, or { "model": null } to use the default.');
      }
      if (!(ROUTE_NAMES as readonly string[]).includes(route)) {
        return fail(res, 404, 'not_found', `There is no route "${route}". Routes are ${ROUTE_NAMES.join(', ')}.`);
      }
      try {
        const routes = routing.select(route, model);
        console.log(`Route ${route} now uses ${model ?? 'the default model'} (changed from the dashboard).`);
        return send(res, 200, { routes });
      } catch (e) {
        if (e instanceof ModelChoiceError) return fail(res, 400, 'invalid_request', e.message);
        throw e;
      }
    }

    if (path === '/v1/admin/usage') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET /v1/admin/usage.');
      const view = (new URL(req.url ?? '', 'http://gateway').searchParams.get('view') ?? 'month') as UsageView;
      if (!USAGE_VIEWS.includes(view)) return fail(res, 400, 'invalid_request', `view must be one of ${USAGE_VIEWS.join(', ')}.`);
      if (!options.ledger) return fail(res, 404, 'not_available', 'This gateway does not record usage.');
      return send(res, 200, usageReport(options.ledger, view, now(), options.budgets, isModelRouting(routing) ? routing.models() : []));
    }
    return fail(res, 404, 'not_found', `No route ${req.method} ${path}.`);
  };

  /** The project a call is for, or undefined after answering with why the call is refused. */
  const caller = (req: IncomingMessage, res: ServerResponse): string | undefined => {
    const header = req.headers.authorization ?? '';
    const tokenProject = identify(header.startsWith('Bearer ') ? header.slice(7).trim() : '');
    if (tokenProject === null) {
      fail(res, 401, 'unauthorized', 'Missing or wrong gateway token. Send Authorization: Bearer <CW_GATEWAY_TOKEN> or your project token.');
      return undefined;
    }
    const named = (req.headers[PROJECT_HEADER] as string | undefined)?.trim() || undefined;
    if (named !== undefined && !PROJECT_PATTERN.test(named)) {
      fail(res, 400, 'invalid_request', `"${named}" is not a project slug. Use letters, digits, ".", "_" and "-", up to 64 characters.`);
      return undefined;
    }
    if (tokenProject !== undefined && named !== undefined && named !== tokenProject) {
      fail(res, 403, 'wrong_project', `This token belongs to project ${tokenProject}, so it cannot make calls for ${named}. Use ${named}'s own token.`);
      return undefined;
    }
    return tokenProject ?? named ?? NO_PROJECT;
  };

  /**
   * POST /v1/embed (ADR 0048): the same order as a completion, without the cache. Redact, budget, provider, then
   * count, audit and log. The vectors are not restored or logged.
   */
  const embed = async (req: IncomingMessage, res: ServerResponse, project: string): Promise<void> => {
    const model = options.embed;
    if (!model) {
      return fail(
        res,
        404,
        'embed_not_configured',
        'This gateway has no embedding model. Add an embed: section to the gateway file (the baseUrl and model of an OpenAI-compatible /embeddings server) to turn on similarity.',
      );
    }
    const id = randomUUID();
    const started = Date.now();
    let request: EmbedRequest;
    try {
      const parsed = EmbedSchema.safeParse(JSON.parse(await readBody(req)));
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message.replace(/\.$/, '')}`);
        return fail(res, 400, 'invalid_request', `The request is not a valid embed request: ${problems.join('; ')}.`);
      }
      request = parsed.data as EmbedRequest;
    } catch (e) {
      if (e instanceof BodyTooLarge) return fail(res, 413, 'too_large', `The request is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB.`);
      return fail(res, 400, 'invalid_request', 'The request body is not JSON.');
    }
    // The redactor works on completion requests: each text goes through it as one message.
    const asMessages: LlmRequest = { task: request.task, system: '', messages: request.inputs.map((content) => ({ role: 'user', content })) };
    const redacted = options.redactor?.redact(asMessages);
    const sentAs = redacted?.request ?? asMessages;
    const sent: EmbedRequest = { task: request.task, inputs: sentAs.messages.map((m) => m.content) };
    const counts = redacted?.counts ?? {};
    const client = model.client;
    const task = `${request.task}:embed`;
    const headers = { 'x-request-id': id };

    const finish = async (entry: { status: number; inputTokens?: number; model?: string; error?: string }): Promise<void> => {
      const ok = entry.status === 200;
      const cost = ok && model.price ? ((entry.inputTokens ?? 0) * model.price.input) / 1_000_000 : undefined;
      const base = {
        id,
        project,
        task,
        provider: client.provider,
        model: entry.model ?? client.model,
        status: entry.status,
        ms: Date.now() - started,
        redacted: counts,
        ...(ok ? { inputTokens: entry.inputTokens ?? 0, outputTokens: 0 } : {}),
        ...(entry.error ? { error: entry.error } : {}),
        ...(cost !== undefined ? { cost } : {}),
      };
      await options.ledger
        ?.record({
          time: now(),
          project,
          model: base.model,
          ...(ok ? { inputTokens: entry.inputTokens ?? 0, outputTokens: 0 } : { failed: true }),
          ...(cost !== undefined ? { cost } : {}),
        })
        .catch((e: Error) => console.error(`Could not save the usage ledger: ${e.message}`));
      if (options.audit) {
        await options.audit
          .write({ time: now().toISOString(), ...base, request: { system: '', messages: sentAs.messages.map((m) => ({ role: m.role, content: m.content })) } })
          .catch((e: Error) => console.error(`Could not write the audit log in ${options.audit?.dir}: ${e.message}`));
      }
      log(base);
    };

    const refusal = options.budgets?.check(project, now());
    if (refusal) {
      await finish({ status: 429, error: 'budget_reached' });
      return fail(res, 429, 'budget_reached', refusal.message, { ...headers, 'retry-after': String(refusal.retryAfter) });
    }
    try {
      const answer = await client.embed(sent);
      await options.budgets?.record(project, answer.usage.inputTokens, now()).catch((e: Error) => console.error(`Could not save budget usage: ${e.message}`));
      await finish({ status: 200, inputTokens: answer.usage.inputTokens, model: answer.model });
      send(res, 200, answer, headers);
    } catch (e) {
      const code: LlmErrorCode = e instanceof LlmError ? e.code : 'provider';
      const message = e instanceof Error ? e.message : String(e);
      const status = STATUS_OF[code];
      await finish({ status, error: code });
      fail(res, status, code, GATEWAY_SIDE.includes(code) ? `${message} This is set on the LLM gateway, not on your machine.` : message, headers);
    }
  };

  return createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET /health.');
      return send(res, 200, { status: 'ok' });
    }
    if (path === '/' && req.method === 'GET') {
      res.writeHead(302, { location: '/dashboard' });
      return res.end();
    }
    if (path === '/dashboard') {
      if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET /dashboard.');
      const nonce = randomBytes(16).toString('base64');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': dashboardCsp(nonce),
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
      });
      return res.end(dashboardHtml(nonce));
    }
    if (path?.startsWith('/v1/admin/')) return admin(req, res, path);
    if (path !== '/v1/complete' && path !== '/v1/embed') {
      return fail(res, 404, 'not_found', `No route ${req.method} ${path}. The gateway serves POST /v1/complete, POST /v1/embed and GET /health.`);
    }
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', `Use POST ${path}.`);
    const project = caller(req, res);
    if (project === undefined) return;
    if (path === '/v1/embed') return embed(req, res, project);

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

    const choice = options.routing.routeFor?.(request.task);
    const client = choice?.client ?? options.routing.clientFor(request.task);
    const redacted = options.redactor?.redact(request);
    const sent = redacted?.request ?? request;
    const counts = redacted?.counts ?? {};
    // Values go back into the text the caller reads; `replay` keeps the placeholders the provider saw.
    const restore = (answer: LlmResponse): LlmResponse =>
      redacted ? { ...answer, text: redacted.restore(answer.text, request.json !== undefined) } : answer;

    /** Audit (awaited, so the record exists before the caller hears back), then the call log. */
    const finish = async (entry: Omit<AuditEntry, 'time' | 'id' | 'project' | 'task' | 'ms' | 'request' | 'redacted'>, reply?: LlmResponse): Promise<void> => {
      const ok = entry.status === 200;
      const cost = ok ? (entry.cached ? 0 : costOf(choice?.price, entry.inputTokens ?? 0, entry.outputTokens ?? 0)) : undefined;
      const base = {
        id,
        project,
        task: request.task,
        ms: Date.now() - started,
        redacted: counts,
        ...entry,
        ...(choice ? { modelName: choice.name } : {}),
        ...(cost !== undefined ? { cost } : {}),
      };
      await options.ledger
        ?.record({
          time: now(),
          project,
          model: choice?.name ?? entry.model ?? client.model,
          ...(ok ? { inputTokens: entry.inputTokens ?? 0, outputTokens: entry.outputTokens ?? 0 } : {}),
          ...(cost !== undefined ? { cost } : {}),
          ...(entry.cached ? { cached: true } : {}),
          ...(ok ? {} : { failed: true }),
        })
        .catch((e: Error) => console.error(`Could not save the usage ledger: ${e.message}`));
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
