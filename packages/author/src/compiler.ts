/**
 * The model behind the Author. `StepCompiler` is the seam: the CLI uses ClaudeCompiler, tests use a
 * scripted compiler, and other providers can be added behind the same interface (see ADR 0006).
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { OUTPUT_SCHEMA, SYSTEM_PROMPT } from './prompt.js';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface CompileResult {
  status: 'compiled' | 'needs_info';
  stepYaml: string;
  questions: string[];
  notes: string;
  confidence: number;
  /** The model that produced the result (may be a fallback model). */
  model: string;
  /** Provider data needed to continue the conversation on a retry. */
  raw?: unknown;
}

export interface CompileRequest {
  userText: string;
  /** Set when asking for a corrected proposal after validation failed. */
  retry?: { previous: CompileResult; feedback: string };
}

export interface StepCompiler {
  readonly model: string;
  compile(request: CompileRequest): Promise<CompileResult>;
}

/** A problem talking to the model, explained in plain words. */
export class AuthorError extends Error {
  override name = 'AuthorError';
}

const ResultSchema = z.object({
  status: z.enum(['compiled', 'needs_info']),
  step_yaml: z.string(),
  questions: z.array(z.string()),
  notes: z.string(),
  confidence: z.number(),
});

export const DEFAULT_MODEL = 'claude-opus-5-5';

export interface ClaudeCompilerOptions {
  model?: string;
  effort?: Effort;
  /** Inject a client (tests, proxies). Defaults to new Anthropic(), which reads ANTHROPIC_API_KEY or an `ant auth login` profile. */
  client?: Pick<Anthropic, 'beta'>;
}

type BetaParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

/**
 * Compiles with Claude through the Messages API: structured JSON output, adaptive thinking (the model's
 * default), the system prompt cached, and server-side refusal fallback enabled so a declined request is
 * retried on a fallback model instead of failing.
 */
export class ClaudeCompiler implements StepCompiler {
  readonly model: string;
  private readonly effort: Effort;
  private client: Pick<Anthropic, 'beta'> | undefined;

  constructor(options: ClaudeCompilerOptions = {}) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.effort = options.effort ?? 'high';
    this.client = options.client;
  }

  async compile(request: CompileRequest): Promise<CompileResult> {
    const messages: BetaParams['messages'] = [];
    if (request.retry) {
      const previous = request.retry.previous.raw as { user: string; content: BetaMessage['content'] } | undefined;
      if (previous) {
        messages.push({ role: 'user', content: previous.user });
        // Pass the assistant turn back unchanged (thinking blocks included).
        messages.push({ role: 'assistant', content: previous.content });
      }
      messages.push({ role: 'user', content: request.retry.feedback });
    } else {
      messages.push({ role: 'user', content: request.userText });
    }

    const params: BetaParams = {
      model: this.model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: this.effort, format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      messages,
    };

    let response: BetaMessage;
    try {
      this.client ??= new Anthropic();
      response = await this.client.beta.messages.create(params);
    } catch (e) {
      throw new AuthorError(describeApiError(e));
    }

    if (response.stop_reason === 'refusal') {
      const category = response.stop_details?.category;
      throw new AuthorError(`Claude declined to compile this step${category ? ` (${category})` : ''}. Rephrase the intent or write the step by hand.`);
    }
    if (response.stop_reason === 'max_tokens') {
      throw new AuthorError('The answer was cut off before it finished. Split the intent into smaller steps.');
    }
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    let parsed: z.infer<typeof ResultSchema>;
    try {
      parsed = ResultSchema.parse(JSON.parse(text));
    } catch {
      throw new AuthorError('Claude returned an answer that was not in the expected format. Try again.');
    }

    const user = request.retry ? request.retry.feedback : request.userText;
    return {
      status: parsed.status,
      stepYaml: parsed.step_yaml,
      questions: parsed.questions,
      notes: parsed.notes,
      confidence: Math.min(1, Math.max(0, parsed.confidence)),
      model: response.model,
      raw: { user, content: response.content },
    };
  }
}

/** Plain explanations for the API errors a tester is likely to meet. Most specific first. */
export function describeApiError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) {
    return 'The Claude API rejected the credentials. Check ANTHROPIC_API_KEY (or run `ant auth login`).';
  }
  if (e instanceof Anthropic.PermissionDeniedError) {
    return 'This API key is not allowed to use the requested model. Check the model name or the key\'s workspace.';
  }
  if (e instanceof Anthropic.NotFoundError) return 'The requested Claude model was not found. Check --model.';
  if (e instanceof Anthropic.RateLimitError) return 'The Claude API rate limit was reached. Wait a moment and try again.';
  if (e instanceof Anthropic.BadRequestError) return `The Claude API did not accept the request: ${e.message}`;
  if (e instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API. Check the network connection.';
  if (e instanceof Anthropic.APIError) return `The Claude API returned an error (${e.status ?? 'unknown'}): ${e.message}`;
  const message = e instanceof Error ? e.message : String(e);
  // Missing credentials are reported by the client before any request, not always as an AnthropicError.
  if (/resolve authentication|api ?key|apiKey/i.test(message)) {
    return 'No Claude API credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.';
  }
  return message;
}
