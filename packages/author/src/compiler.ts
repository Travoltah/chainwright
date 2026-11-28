/**
 * The model behind the Author. `StepCompiler` is the seam the Author uses; `LlmCompiler` implements it on any
 * `LlmClient` from @chainwright/llm (Claude by default, or an OpenAI-compatible server), and tests use a
 * scripted compiler or a scripted LlmClient (ADR 0006, ADR 0020).
 */
import { createLlmClient, LlmError, type Effort, type LlmClient, type LlmMessage, type ProviderName } from '@chainwright/llm';
import { z } from 'zod';
import { OUTPUT_SCHEMA, SYSTEM_PROMPT } from './prompt.js';

export type { Effort } from '@chainwright/llm';
export { DEFAULT_CLAUDE_MODEL as DEFAULT_MODEL } from '@chainwright/llm';

export interface CompileResult {
  status: 'compiled' | 'needs_info';
  stepYaml: string;
  questions: string[];
  notes: string;
  confidence: number;
  /** The model that produced the result (may be a fallback model). */
  model: string;
  /** Data needed to continue the conversation on a retry. */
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

/** What the conversation so far looked like, kept on the result so a retry can continue it. */
interface Turn {
  user: string;
  assistant: Extract<LlmMessage, { role: 'assistant' }>;
}

export interface LlmCompilerOptions {
  client: LlmClient;
  /** Default `high`. */
  effort?: Effort;
}

/** Compiles steps with any LlmClient: one request per attempt, JSON output checked against OUTPUT_SCHEMA. */
export class LlmCompiler implements StepCompiler {
  readonly model: string;
  private readonly client: LlmClient;
  private readonly effort: Effort;

  constructor(options: LlmCompilerOptions) {
    this.client = options.client;
    this.model = options.client.model;
    this.effort = options.effort ?? 'high';
  }

  async compile(request: CompileRequest): Promise<CompileResult> {
    const messages: LlmMessage[] = [];
    if (request.retry) {
      const previous = request.retry.previous.raw as Turn | undefined;
      if (previous) messages.push({ role: 'user', content: previous.user }, previous.assistant);
      messages.push({ role: 'user', content: request.retry.feedback });
    } else {
      messages.push({ role: 'user', content: request.userText });
    }

    let response;
    try {
      response = await this.client.complete({
        task: 'author',
        system: SYSTEM_PROMPT,
        messages,
        json: { name: 'compiled_step', schema: OUTPUT_SCHEMA },
        effort: this.effort,
      });
    } catch (e) {
      throw new AuthorError(e instanceof LlmError || e instanceof Error ? e.message : String(e));
    }

    const label = this.client.label;
    if (response.stop === 'refusal') {
      const category = response.refusalCategory;
      throw new AuthorError(`${label} declined to compile this step${category ? ` (${category})` : ''}. Rephrase the intent or write the step by hand.`);
    }
    if (response.stop === 'max_tokens') {
      throw new AuthorError('The answer was cut off before it finished. Split the intent into smaller steps.');
    }
    let parsed: z.infer<typeof ResultSchema>;
    try {
      parsed = ResultSchema.parse(JSON.parse(response.text));
    } catch {
      throw new AuthorError(`${label} returned an answer that was not in the expected format. Try again.`);
    }

    const turn: Turn = {
      user: request.retry ? request.retry.feedback : request.userText,
      assistant: { role: 'assistant', content: response.text, ...(response.replay !== undefined ? { replay: response.replay } : {}) },
    };
    return {
      status: parsed.status,
      stepYaml: parsed.step_yaml,
      questions: parsed.questions,
      notes: parsed.notes,
      confidence: Math.min(1, Math.max(0, parsed.confidence)),
      model: response.model,
      raw: turn,
    };
  }
}

/** Settings for the Author's model, as the CLI takes them. */
export interface CompilerOptions {
  provider?: ProviderName;
  model?: string;
  baseUrl?: string;
  /** Send calls through the LLM gateway at this URL (it chooses provider and model). */
  gateway?: string;
  /** With `gateway`: the project the calls count against (budgets, audit log). */
  project?: string;
  /** For openai-compatible: the environment variable holding the key. Default OPENAI_API_KEY. */
  apiKeyEnv?: string;
  effort?: Effort;
}

/** The Author's compiler for these settings. Credentials come from the environment (see createLlmClient). */
export function createCompiler(options: CompilerOptions, env?: Record<string, string | undefined>): LlmCompiler {
  let client: LlmClient;
  try {
    client = createLlmClient(
      {
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.gateway ? { gateway: options.gateway } : {}),
        ...(options.project ? { project: options.project } : {}),
        ...(options.apiKeyEnv ? { apiKeyEnv: options.apiKeyEnv } : {}),
      },
      env,
    );
  } catch (e) {
    throw new AuthorError((e as Error).message);
  }
  return new LlmCompiler({ client, ...(options.effort ? { effort: options.effort } : {}) });
}
