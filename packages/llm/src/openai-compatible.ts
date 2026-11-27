/**
 * Any server that speaks the OpenAI Chat Completions API: OpenAI itself, and self-hosted model servers such as
 * vLLM, Ollama or LM Studio. Plain fetch, so no extra dependency. Effort is not sent: few such servers support it.
 */
import { DEFAULT_MAX_TOKENS, LlmError, type LlmClient, type LlmErrorCode, type LlmRequest, type LlmResponse } from './types.js';

export interface OpenAiCompatibleOptions {
  /** The API root, e.g. https://api.openai.com/v1 or http://localhost:11434/v1. */
  baseUrl: string;
  model: string;
  /** Sent as a bearer token when set. Self-hosted servers often need none. */
  apiKey?: string;
  /** Give up after this long. Default 10 minutes. */
  timeoutMs?: number;
  /** Inject fetch (tests). */
  fetch?: typeof fetch;
}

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
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const body = {
      model: this.model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: [{ role: 'system', content: request.system }, ...request.messages.map((m) => ({ role: m.role, content: m.content }))],
      ...(request.json
        ? { response_format: { type: 'json_schema', json_schema: { name: request.json.name, schema: request.json.schema, strict: true } } }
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
      text: choice.message?.content ?? '',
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
    if (status === 401) return this.error('auth', `${this.label} rejected the credentials${suffix}. Check OPENAI_API_KEY.`);
    if (status === 403) return this.error('permission', `${this.label} refused the request${suffix}. Check the key's access to model "${this.model}".`);
    if (status === 404) return this.error('not_found', `${this.label} has no model "${this.model}" (or no /chat/completions)${suffix}. Check --model and --base-url.`);
    if (status === 429) return this.error('rate_limit', `${this.label} rate limit was reached. Wait a moment and try again.`);
    if (status === 400 || status === 422) return this.error('bad_request', `${this.label} did not accept the request${suffix}`);
    return this.error('provider', `${this.label} returned an error (${status})${suffix}`);
  }
}

/** The `error.message` of an OpenAI-style error body, if there is one. */
function errorDetail(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string };
    const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    return typeof message === 'string' && message ? message.replace(/\.$/, '') : undefined;
  } catch {
    return text.trim().slice(0, 200) || undefined;
  }
}
