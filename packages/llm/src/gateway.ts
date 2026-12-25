/**
 * Calls the LLM gateway (services/llm-gateway, ADR 0021) instead of a provider. The gateway chooses the provider
 * and model for each task and holds the credentials; the caller holds only the gateway token.
 */
import { LlmError, type EmbedRequest, type EmbedResponse, type LlmClient, type LlmErrorCode, type LlmRequest, type LlmResponse } from './types.js';

export interface GatewayClientOptions {
  /** The gateway's address, e.g. http://localhost:8090. */
  url: string;
  /** CW_GATEWAY_TOKEN, sent as a bearer token. */
  token?: string;
  /** The project the calls are for, sent as X-Chainwright-Project; budgets and the audit log use it. */
  project?: string;
  /** Give up after this long. Default 10 minutes. */
  timeoutMs?: number;
  /** Inject fetch (tests). */
  fetch?: typeof fetch;
}

const CODES: LlmErrorCode[] = ['no_credentials', 'auth', 'permission', 'not_found', 'rate_limit', 'bad_request', 'connection', 'provider', 'budget_reached', 'not_configured'];

export class GatewayClient implements LlmClient {
  readonly provider = 'gateway';
  readonly label: string;
  /** The gateway picks the model per task; responses name the model that answered. */
  readonly model: string;
  private readonly endpoint: string;
  private readonly embedEndpoint: string;
  private readonly token: string | undefined;
  private readonly project: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GatewayClientOptions) {
    let base: URL | undefined;
    try {
      base = new URL(options.url);
    } catch {
      base = undefined;
    }
    if (!base || (base.protocol !== 'http:' && base.protocol !== 'https:')) {
      throw new LlmError('bad_request', `"${options.url}" is not a gateway address. Give its URL, for example http://localhost:8090.`, 'gateway');
    }
    this.endpoint = `${base.href.replace(/\/+$/, '')}/v1/complete`;
    this.embedEndpoint = `${base.href.replace(/\/+$/, '')}/v1/embed`;
    this.label = `The LLM gateway at ${base.host}`;
    this.model = `the gateway at ${base.host}`;
    this.token = options.token;
    this.project = options.project;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    return this.post<LlmResponse>(this.endpoint, request);
  }

  /** Turns texts into vectors with the gateway's embedding model (`embed:`, ADR 0048). `not_configured` when it has none. */
  async embed(request: EmbedRequest): Promise<EmbedResponse> {
    return this.post<EmbedResponse>(this.embedEndpoint, request);
  }

  private async post<T>(endpoint: string, request: LlmRequest | EmbedRequest): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(this.project ? { 'x-chainwright-project': this.project } : {}),
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && e.name === 'TimeoutError';
      throw new LlmError(
        'connection',
        timedOut
          ? `${this.label} did not answer within ${Math.round(this.timeoutMs / 1000)} s.`
          : `Could not reach the LLM gateway at ${endpoint}. Check --gateway and that the gateway is running.`,
        this.provider,
      );
    }

    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new LlmError('provider', `${this.label} answered with something that is not JSON (HTTP ${res.status}). Check that --gateway points at the LLM gateway.`, this.provider);
    }
    if (res.ok) return body as T;

    const error = (body as { error?: { code?: unknown; message?: unknown } }).error;
    const message = typeof error?.message === 'string' ? error.message : `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new LlmError('auth', `${this.label} rejected the gateway token. Set CW_GATEWAY_TOKEN to the token the gateway was started with.`, this.provider);
    }
    const named = error?.code === 'embed_not_configured' ? 'not_configured' : error?.code;
    const code = CODES.find((c) => c === named) ?? (res.status === 400 || res.status === 413 ? 'bad_request' : res.status === 403 ? 'permission' : 'provider');
    throw new LlmError(code, message, this.provider);
  }
}
