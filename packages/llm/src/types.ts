/**
 * The provider-neutral interface every AI call in Chainwright goes through (ADR 0020). Requests and responses
 * are plain JSON so the same shapes can travel to the LLM gateway (build plan slice 3.2) unchanged.
 */

/** What the call is for. The gateway routes and budgets by task; providers ignore it. */
export type LlmTask = 'author' | 'heal' | 'triage';

/** How hard the model should think. Providers without such a setting ignore it. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export type LlmMessage =
  | { role: 'user'; content: string }
  /**
   * An earlier answer. `replay` is the `replay` of that response: provider data (for Claude, the content blocks
   * including thinking) that the same provider needs to continue the conversation exactly. Other providers use `content`.
   */
  | { role: 'assistant'; content: string; replay?: unknown };

export interface LlmRequest {
  task: LlmTask;
  /** Instructions that stay the same across calls (providers may cache them). */
  system: string;
  messages: LlmMessage[];
  /** Ask for JSON that matches this JSON Schema (objects need `additionalProperties: false` and `required`). */
  json?: { name: string; schema: Record<string, unknown> };
  /** Most tokens in the answer. Default 16000. */
  maxTokens?: number;
  effort?: Effort;
}

export type LlmStop = 'end' | 'max_tokens' | 'refusal';

export interface LlmResponse {
  /** The answer's text (the JSON text when `json` was asked for). */
  text: string;
  /** `max_tokens`: cut off before it finished. `refusal`: the model declined. */
  stop: LlmStop;
  /** Why the model declined, when the provider says (for Claude, e.g. `cyber`). */
  refusalCategory?: string;
  /** The provider that answered, e.g. `claude`. */
  provider: string;
  /** The model that answered (may be a fallback model). */
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  /** Pass back as `replay` on the assistant message to continue the conversation. */
  replay?: unknown;
}

export interface LlmClient {
  /** Short provider id, e.g. `claude` or `openai-compatible`. */
  readonly provider: string;
  /** How messages name the provider, e.g. `Claude`. */
  readonly label: string;
  /** The model asked for by default. */
  readonly model: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export type LlmErrorCode =
  | 'no_credentials'
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limit'
  | 'bad_request'
  | 'connection'
  | 'provider'
  /** The LLM gateway refused the call because the project has used its token budget. Do not retry. */
  | 'budget_reached';

/** A problem talking to a model, explained in plain words. `code` lets callers decide whether to retry. */
export class LlmError extends Error {
  override name = 'LlmError';
  constructor(
    readonly code: LlmErrorCode,
    message: string,
    readonly provider: string,
  ) {
    super(message);
  }
}

export const DEFAULT_MAX_TOKENS = 16000;
