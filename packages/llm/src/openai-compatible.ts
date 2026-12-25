/**
 * Any server that speaks the OpenAI Chat Completions API: OpenAI itself, and self-hosted model servers such as
 * vLLM, Ollama or LM Studio. Plain fetch, so no extra dependency. Effort is not sent: few such servers support it.
 */
import {
  DEFAULT_MAX_TOKENS,
  LlmError,
  type EmbedRequest,
  type EmbedResponse,
  type Embedder,
  type LlmClient,
  type LlmErrorCode,
  type LlmRequest,
  type LlmResponse,
} from './types.js';

export interface OpenAiCompatibleOptions {
  /** The API root, e.g. https://api.openai.com/v1 or http://localhost:11434/v1. */
  baseUrl: string;
  model: string;
  /** Sent as a bearer token when set. Self-hosted servers often need none. */
  apiKey?: string;
  /** The environment variable the key came from, named in error messages. Default OPENAI_API_KEY. */
  apiKeyName?: string;
  /**
   * How a JSON answer is asked for. `schema` (default) sends a strict JSON Schema and falls back to `object`
   * when the server does not accept one; `object` asks for any JSON object and puts the schema in the prompt.
   */
  jsonMode?: JsonMode;
  /** Give up after this long. Default 10 minutes. */
  timeoutMs?: number;
  /** Inject fetch (tests). */
  fetch?: typeof fetch;
}

export const JSON_MODES = ['schema', 'object'] as const;
export type JsonMode = (typeof JSON_MODES)[number];

interface ChatCompletion {
  model?: string;
  choices?: { finish_reason?: string | null; message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class OpenAiCompatibleProvider implements LlmClient {
  readonly provider = 'openai-compatible';
  readonly label: string;
  readonly model: string;
  private readonly url: string;
  private readonly apiKey: string | undefined;
  private readonly apiKeyName: string;
  private jsonMode: JsonMode;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatibleOptions) {
    let base: URL | undefined;
    try {
      base = new URL(options.baseUrl);
    } catch {
      base = undefined;
    }
    if (!base || (base.protocol !== 'http:' && base.protocol !== 'https:')) {
      throw new LlmError('bad_request', `"${options.baseUrl}" is not a URL. Give the API root, for example http://localhost:11434/v1.`, 'openai-compatible');
    }
    this.url = `${base.href.replace(/\/+$/, '')}/chat/completions`;
    this.label = `The model server at ${base.host}`;
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.apiKeyName = options.apiKeyName ?? 'OPENAI_API_KEY';
    this.jsonMode = options.jsonMode ?? 'schema';
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    try {
      return await this.send(request, this.jsonMode);
    } catch (e) {
      // Some servers (and some models on them) reject strict JSON Schemas; ask for a plain JSON object instead,
      // and remember that for later calls. The caller validates the answer either way.
      if (request.json && this.jsonMode === 'schema' && e instanceof LlmError && e.code === 'bad_request') {
        const answer = await this.send(request, 'object');
        this.jsonMode = 'object';
        return answer;
      }
      throw e;
    }
  }

  private async send(request: LlmRequest, mode: JsonMode): Promise<LlmResponse> {
    const system =
      request.json && mode === 'object'
        ? `${request.system}\n\nAnswer with one JSON object, and nothing else, that matches this JSON Schema:\n${JSON.stringify(request.json.schema)}`
        : request.system;
    const body = {
      model: this.model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: [{ role: 'system', content: system }, ...request.messages.map((m) => ({ role: m.role, content: m.content }))],
      ...(request.json
        ? mode === 'schema'
          ? { response_format: { type: 'json_schema', json_schema: { name: request.json.name, schema: request.json.schema, strict: true } } }
          : { response_format: { type: 'json_object' } }
        : {}),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && e.name === 'TimeoutError';
      throw this.error('connection', timedOut ? `${this.label} did not answer within ${Math.round(this.timeoutMs / 1000)} s.` : `Could not reach ${this.url}. Check --base-url and that the server is running.`);
    }

    const text = await res.text();
    if (!res.ok) throw this.httpError(res.status, text);
    let data: ChatCompletion;
    try {
      data = JSON.parse(text) as ChatCompletion;
    } catch {
      throw this.error('provider', `${this.label} answered with something that is not JSON. Check that --base-url points at an OpenAI-compatible API (it usually ends in /v1).`);
    }
    const choice = data.choices?.[0];
    if (!choice) throw this.error('provider', `${this.label} returned no answer.`);
    const refused = Boolean(choice.message?.refusal) || choice.finish_reason === 'content_filter';
    return {
      // Some hosted open-weight models (gpt-oss, for one) leave a trailing end-of-turn marker such as <|return|> in the text.
      text: (choice.message?.content ?? '').replace(/(?:\s*<\|[a-z_]+\|>)+\s*$/, ''),
      stop: refused ? 'refusal' : choice.finish_reason === 'length' ? 'max_tokens' : 'end',
      provider: this.provider,
      model: data.model ?? this.model,
      usage: { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 },
    };
  }

  private error(code: LlmErrorCode, message: string): LlmError {
    return new LlmError(code, message, this.provider);
  }

  private httpError(status: number, text: string): LlmError {
    const detail = errorDetail(text);
    const suffix = detail ? `: ${detail}` : '';
    if (status === 401) return this.error('auth', `${this.label} rejected the credentials${suffix}. Check ${this.apiKeyName}.`);
    if (status === 403) return this.error('permission', `${this.label} refused the request${suffix}. Check the key's access to model "${this.model}".`);
    if (status === 410)
      return this.error('not_found', `${this.label} no longer offers model "${this.model}"${suffix}. Choose another model (on the gateway dashboard, or with --model).`);
    if (status === 404) return this.error('not_found', `${this.label} has no model "${this.model}" (or no /chat/completions)${suffix}. Check --model and --base-url.`);
    if (status === 429) return this.error('rate_limit', `${this.label} rate limit was reached. Wait a moment and try again.`);
    if (status === 400 || status === 422) return this.error('bad_request', `${this.label} did not accept the request${suffix}`);
    return this.error('provider', `${this.label} returned an error (${status})${suffix}`);
  }
}

/** The `error.message` of an OpenAI-style error body, or the `detail` of a problem+json body, if there is one. */
function errorDetail(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; detail?: unknown };
    const message = typeof parsed.error === 'string' ? parsed.error : (parsed.error?.message ?? parsed.detail);
    return typeof message === 'string' && message ? message.replace(/\.$/, '') : undefined;
  } catch {
    return text.trim().slice(0, 200) || undefined;
  }
}

export interface OpenAiCompatibleEmbedderOptions {
  /** The API root, e.g. https://api.openai.com/v1 or http://localhost:11434/v1. */
  baseUrl: string;
  /** The embedding model, e.g. text-embedding-3-small or nomic-embed-text. */
  model: string;
  apiKey?: string;
  /** The environment variable the key came from, named in error messages. */
  apiKeyName?: string;
  /** Give up after this long. Default 60 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface EmbeddingList {
  model?: string;
  data?: { embedding?: unknown; index?: number }[];
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

/** Any server that speaks the OpenAI Embeddings API (`POST /embeddings`): OpenAI, Ollama, vLLM, LM Studio and others. */
export class OpenAiCompatibleEmbedder implements Embedder {
  readonly provider = 'openai-compatible';
  readonly label: string;
  readonly model: string;
  private readonly url: string;
  private readonly apiKey: string | undefined;
  private readonly apiKeyName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatibleEmbedderOptions) {
    let base: URL | undefined;
    try {
      base = new URL(options.baseUrl);
    } catch {
      base = undefined;
    }
    if (!base || (base.protocol !== 'http:' && base.protocol !== 'https:')) {
      throw new LlmError('bad_request', `"${options.baseUrl}" is not a URL. Give the API root, for example http://localhost:11434/v1.`, 'openai-compatible');
    }
    this.url = `${base.href.replace(/\/+$/, '')}/embeddings`;
    this.label = `The embedding server at ${base.host}`;
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.apiKeyName = options.apiKeyName ?? 'the key variable';
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async embed(request: EmbedRequest): Promise<EmbedResponse> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model, input: request.inputs }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && e.name === 'TimeoutError';
      throw new LlmError('connection', timedOut ? `${this.label} did not answer within ${Math.round(this.timeoutMs / 1000)} s.` : `Could not reach ${this.url}. Check embed.baseUrl and that the server is running.`, this.provider);
    }
    const text = await res.text();
    if (!res.ok) {
      const detail = errorDetail(text);
      const suffix = detail ? `: ${detail}` : '';
      const fail = (code: LlmErrorCode, message: string): LlmError => new LlmError(code, message, this.provider);
      if (res.status === 401) throw fail('auth', `${this.label} rejected the credentials${suffix}. Check ${this.apiKeyName}.`);
      if (res.status === 403) throw fail('permission', `${this.label} refused the request${suffix}.`);
      if (res.status === 404) throw fail('not_found', `${this.label} has no model "${this.model}" (or no /embeddings)${suffix}. Check embed.model and embed.baseUrl.`);
      if (res.status === 429) throw fail('rate_limit', `${this.label} rate limit was reached. Wait a moment and try again.`);
      if (res.status === 400 || res.status === 422) throw fail('bad_request', `${this.label} did not accept the request${suffix}`);
      throw fail('provider', `${this.label} returned an error (${res.status})${suffix}`);
    }
    let data: EmbeddingList;
    try {
      data = JSON.parse(text) as EmbeddingList;
    } catch {
      throw new LlmError('provider', `${this.label} answered with something that is not JSON. Check that embed.baseUrl points at an OpenAI-compatible API (it usually ends in /v1).`, this.provider);
    }
    const items = [...(data.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = items.map((d) => d.embedding);
    const valid = vectors.length === request.inputs.length && vectors.every((v) => Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === 'number' && Number.isFinite(n)));
    if (!valid) throw new LlmError('provider', `${this.label} did not return one vector of numbers per text (${request.inputs.length} sent, ${vectors.length} returned).`, this.provider);
    return {
      vectors: vectors as number[][],
      provider: this.provider,
      model: data.model ?? this.model,
      usage: { inputTokens: data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0 },
    };
  }
}
