import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { ClaudeProvider, LlmError, type LlmClient, type LlmRequest, type LlmResponse } from '@chainwright/llm';
import { AuthorError, createCompiler, LlmCompiler } from './compiler.js';
import { OUTPUT_SCHEMA, SYSTEM_PROMPT } from './prompt.js';

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** A stand-in for client.beta.messages.create that records requests and returns a canned message. */
function fakeClaude(reply: (params: Params) => Record<string, unknown>) {
  const calls: Params[] = [];
  const client = {
    beta: {
      messages: {
        create: async (params: Params) => {
          calls.push(params);
          return reply(params);
        },
      },
    },
  } as unknown as Pick<Anthropic, 'beta'>;
  return { client, calls };
}

const answer = (json: unknown, extra: Record<string, unknown> = {}) => ({
  model: 'claude-opus-5-5',
  stop_reason: 'end_turn',
  stop_details: null,
  content: [
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'text', text: JSON.stringify(json) },
  ],
  ...extra,
});

/** An LlmClient that answers from a script and records what it was asked. */
function scripted(replies: Partial<LlmResponse>[], label = 'The model server at test'): { client: LlmClient; asked: LlmRequest[] } {
  const asked: LlmRequest[] = [];
  const client: LlmClient = {
    provider: 'scripted',
    label,
    model: 'scripted-model',
    complete: async (request) => {
      asked.push(request);
      return { text: '', stop: 'end', provider: 'scripted', model: 'scripted-model', usage: { inputTokens: 0, outputTokens: 0 }, ...replies.shift() };
    },
  };
  return { client, asked };
}

const good = JSON.stringify({ status: 'compiled', step_yaml: 'actions: []', questions: [], notes: 'ok', confidence: 0.5 });

describe('LlmCompiler with Claude (same requests as before the LLM interface)', () => {
  it('sends a structured, cached request with refusal fallback and parses the answer', async () => {
    const { client, calls } = fakeClaude(() =>
      answer({ status: 'compiled', step_yaml: 'actions: []', questions: [], notes: 'ok', confidence: 1.4 }),
    );
    const compiler = new LlmCompiler({ client: new ClaudeProvider({ client }) });
    const result = await compiler.compile({ userText: 'Step to compile: ...' });

    const p = calls[0];
    assert.deepEqual(p, {
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'high', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      messages: [{ role: 'user', content: 'Step to compile: ...' }],
    });

    assert.equal(compiler.model, 'claude-opus-5-5');
    assert.equal(result.status, 'compiled');
    assert.equal(result.confidence, 1, 'confidence is clamped to 0..1');
    assert.equal(result.model, 'claude-opus-5-5');
  });

  it('continues the conversation on a retry, passing the assistant turn back unchanged', async () => {
    const { client, calls } = fakeClaude(() =>
      answer({ status: 'compiled', step_yaml: 'actions: []', questions: [], notes: '', confidence: 0.5 }),
    );
    const compiler = new LlmCompiler({ client: new ClaudeProvider({ client, model: 'claude-sonnet-5-5' }), effort: 'medium' });
    const first = await compiler.compile({ userText: 'original prompt' });
    await compiler.compile({ userText: 'original prompt', retry: { previous: first, feedback: 'fix the role' } });
    const messages = calls[1]?.messages ?? [];
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[0], { role: 'user', content: 'original prompt' });
    const firstContent = answer({ status: 'compiled', step_yaml: 'actions: []', questions: [], notes: '', confidence: 0.5 }).content;
    assert.deepEqual(messages[1], { role: 'assistant', content: firstContent }, 'the content blocks, thinking included, go back unchanged');
    assert.deepEqual(messages[2], { role: 'user', content: 'fix the role' });
    assert.equal(calls[1]?.model, 'claude-sonnet-5-5');
    assert.equal(calls[1]?.output_config?.effort, 'medium');
  });

  it('explains refusals, truncation, malformed answers and API errors as before', async () => {
    const compile = (reply: Record<string, unknown>) =>
      new LlmCompiler({ client: new ClaudeProvider({ client: fakeClaude(() => reply).client }) }).compile({ userText: 'x' });
    await assert.rejects(
      compile(answer({}, { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: '' } })),
      /^AuthorError: Claude declined to compile this step \(cyber\)\. Rephrase the intent/,
    );
    await assert.rejects(compile(answer({}, { stop_reason: 'max_tokens' })), /cut off/);
    await assert.rejects(compile({ ...answer({}), content: [{ type: 'text', text: 'not json' }] }), /^AuthorError: Claude returned an answer that was not in the expected format/);

    const failing = {
      beta: { messages: { create: async () => { throw new Anthropic.APIConnectionError({ message: 'down' }); } } },
    } as unknown as Pick<Anthropic, 'beta'>;
    await assert.rejects(
      new LlmCompiler({ client: new ClaudeProvider({ client: failing }) }).compile({ userText: 'x' }),
      (e: unknown) => e instanceof AuthorError && /Could not reach the Claude API/.test(e.message),
    );
  });
});

describe('LlmCompiler with any provider', () => {
  it('asks for the author task with the JSON schema, and replays the turn as text for providers without replay data', async () => {
    const { client, asked } = scripted([{ text: good }, { text: good }]);
    const compiler = new LlmCompiler({ client });
    const first = await compiler.compile({ userText: 'prompt' });
    assert.equal(first.model, 'scripted-model');
    await compiler.compile({ userText: 'prompt', retry: { previous: first, feedback: 'try again' } });

    assert.equal(asked[0]?.task, 'author');
    assert.equal(asked[0]?.system, SYSTEM_PROMPT);
    assert.deepEqual(asked[0]?.json, { name: 'compiled_step', schema: OUTPUT_SCHEMA });
    assert.equal(asked[0]?.effort, 'high');
    assert.deepEqual(asked[1]?.messages, [
      { role: 'user', content: 'prompt' },
      { role: 'assistant', content: good },
      { role: 'user', content: 'try again' },
    ]);
  });

  it('names the provider in refusals and format errors, and passes provider errors through', async () => {
    const refused = scripted([{ stop: 'refusal' }]);
    await assert.rejects(new LlmCompiler({ client: refused.client }).compile({ userText: 'x' }), /^AuthorError: The model server at test declined to compile this step\. Rephrase/);
    const bad = scripted([{ text: '{"status":"maybe"}' }]);
    await assert.rejects(new LlmCompiler({ client: bad.client }).compile({ userText: 'x' }), /The model server at test returned an answer that was not in the expected format/);
    const failing: LlmClient = { ...scripted([]).client, complete: async () => { throw new LlmError('rate_limit', 'Slow down.', 'scripted'); } };
    await assert.rejects(new LlmCompiler({ client: failing }).compile({ userText: 'x' }), (e: unknown) => e instanceof AuthorError && e.message === 'Slow down.');
  });

  it('createCompiler picks the provider from settings and explains bad ones', () => {
    assert.equal(createCompiler({}).model, 'claude-opus-5-5');
    assert.equal(createCompiler({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'qwen3' }, {}).model, 'qwen3');
    assert.throws(() => createCompiler({ provider: 'openai-compatible' }, {}), (e: unknown) => e instanceof AuthorError && /needs a base URL and a model/.test(e.message));
  });
});

describe('the Author system prompt', () => {
  it('shows that click takes its target directly, the mistake models made in the demo', () => {
    assert.match(SYSTEM_PROMPT, /click: <target>, written directly: click: \{ role: button, name: Log in \} \(never click: \{ target: \.\.\. \}\)/);
  });
});
