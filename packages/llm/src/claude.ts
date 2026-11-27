/**
 * Claude through the Messages API: structured JSON output, adaptive thinking (the model's default), the system
 * prompt cached, and server-side refusal fallback so a declined request is retried on a fallback model.
 */
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_MAX_TOKENS, LlmError, type LlmClient, type LlmErrorCode, type LlmRequest, type LlmResponse } from './types.js';

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

export interface ClaudeProviderOptions {
  model?: string;
  /** Inject a client (tests, proxies). Defaults to new Anthropic(), which reads ANTHROPIC_API_KEY or an `ant auth login` profile. */
  client?: Pick<Anthropic, 'beta'>;
}

type BetaParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

export class ClaudeProvider implements LlmClient {
  readonly provider = 'claude';
  readonly label = 'Claude';
  readonly model: string;
  private client: Pick<Anthropic, 'beta'> | undefined;

  constructor(options: ClaudeProviderOptions = {}) {
    this.model = options.model ?? DEFAULT_CLAUDE_MODEL;
    this.client = options.client;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const messages: BetaParams['messages'] = request.messages.map((m) =>
      // Pass an earlier assistant turn back unchanged (thinking blocks included) when we have it.
      m.role === 'assistant' && Array.isArray(m.replay)
        ? { role: 'assistant', content: m.replay as BetaMessage['content'] }
        : { role: m.role, content: m.content },
    );
    const outputConfig: BetaParams['output_config'] = {
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.json ? { format: { type: 'json_schema', schema: request.json.schema } } : {}),
    };
    const params: BetaParams = {
      model: this.model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
      ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
      messages,
    };

    let response: BetaMessage;
    try {
      this.client ??= new Anthropic();
      response = await this.client.beta.messages.create(params);
    } catch (e) {
      const { code, message } = describeClaudeError(e);
      throw new LlmError(code, message, this.provider);
    }

    const stop = response.stop_reason === 'refusal' ? 'refusal' : response.stop_reason === 'max_tokens' ? 'max_tokens' : 'end';
    const category = response.stop_reason === 'refusal' ? response.stop_details?.category : undefined;
    return {
      text: response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''),
      stop,
      ...(category ? { refusalCategory: category } : {}),
      provider: this.provider,
      model: response.model,
      usage: { inputTokens: totalInput(response.usage), outputTokens: response.usage?.output_tokens ?? 0 },
      replay: response.content,
    };
  }
}

function totalInput(usage: BetaMessage['usage'] | undefined): number {
  if (!usage) return 0;
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

/** Plain explanations for the API errors a tester is likely to meet. Most specific first. */
export function describeClaudeError(e: unknown): { code: LlmErrorCode; message: string } {
  if (e instanceof Anthropic.AuthenticationError) {
    return { code: 'auth', message: 'The Claude API rejected the credentials. Check ANTHROPIC_API_KEY (or run `ant auth login`).' };
  }
  if (e instanceof Anthropic.PermissionDeniedError) {
    return { code: 'permission', message: "This API key is not allowed to use the requested model. Check the model name or the key's workspace." };
  }
  if (e instanceof Anthropic.NotFoundError) return { code: 'not_found', message: 'The requested Claude model was not found. Check --model.' };
  if (e instanceof Anthropic.RateLimitError) return { code: 'rate_limit', message: 'The Claude API rate limit was reached. Wait a moment and try again.' };
  if (e instanceof Anthropic.BadRequestError) return { code: 'bad_request', message: `The Claude API did not accept the request: ${e.message}` };
  if (e instanceof Anthropic.APIConnectionError) return { code: 'connection', message: 'Could not reach the Claude API. Check the network connection.' };
  if (e instanceof Anthropic.APIError) {
    return { code: 'provider', message: `The Claude API returned an error (${e.status ?? 'unknown'}): ${e.message}` };
  }
  const message = e instanceof Error ? e.message : String(e);
  // Missing credentials are reported by the client before any request, not always as an AnthropicError.
  if (/resolve authentication|api ?key|apiKey/i.test(message)) {
    return { code: 'no_credentials', message: 'No Claude API credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.' };
  }
  return { code: 'provider', message };
}
