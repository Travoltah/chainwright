import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { AuthorError, ClaudeCompiler, describeApiError } from './compiler.js';
import { OUTPUT_SCHEMA, SYSTEM_PROMPT } from './prompt.js';

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** A stand-in for client.beta.messages.create that records requests and returns a canned message. */
function fakeClient(reply: (params: Params) => Record<string, unknown>) {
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

describe('ClaudeCompiler', () => {
  it('sends a structured, cached request with refusal fallback and parses the answer', async () => {
    const { client, calls } = fakeClient(() =>
      answer({ status: 'compiled', step_yaml: 'actions: []', questions: [], notes: 'ok', confidence: 1.4 }),
    );
    const compiler = new ClaudeCompiler({ client });
    const result = await compiler.compile({ userText: 'Step to compile: ...' });

    const p = calls[0];
    assert.equal(p?.model, 'claude-opus-5-5');
    assert.deepEqual(p?.betas, ['server-side-fallback-2026-07-01']);
    assert.equal(p?.fallbacks, 'default');
    assert.deepEqual(p?.output_config, { effort: 'high', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } });
    assert.deepEqual(p?.system, [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    assert.equal('thinking' in (p ?? {}), false, 'thinking is left to the model default (adaptive)');
    assert.deepEqual(p?.messages, [{ role: 'user', content: 'Step to compile: ...' }]);

    assert.equal(result.status, 'compiled');
    assert.equal(result.confidence, 1, 'confidence is clamped to 0..1');
    assert.equal(result.model, 'claude-opus-5-5');
  });

  it('continues the conversation on a retry, passing the assistant turn back unchanged', async () => {
    const { client, calls } = fakeClient(() =>
      answer({ status: 'compiled', step_yaml: 'actions: []', questions: [], notes: '', confidence: 0.5 }),
    );
    const compiler = new ClaudeCompiler({ client, model: 'claude-sonnet-5-5', effort: 'medium' });
    const first = await compiler.compile({ userText: 'original prompt' });
    await compiler.compile({ userText: 'original prompt', retry: { previous: first, feedback: 'fix the role' } });
    const messages = calls[1]?.messages ?? [];
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[0], { role: 'user', content: 'original prompt' });
    assert.equal(messages[1]?.role, 'assistant');
    assert.deepEqual(messages[1]?.content, (first.raw as { content: unknown }).content);
    assert.deepEqual(messages[2], { role: 'user', content: 'fix the role' });
    assert.equal(calls[1]?.model, 'claude-sonnet-5-5');
    assert.equal(calls[1]?.output_config?.effort, 'medium');
  });

  it('explains refusals, truncation and malformed answers', async () => {
    const refusal = fakeClient(() => answer({}, { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: '' } }));
    await assert.rejects(new ClaudeCompiler({ client: refusal.client }).compile({ userText: 'x' }), /declined to compile this step \(cyber\)/);
    const cut = fakeClient(() => answer({}, { stop_reason: 'max_tokens' }));
    await assert.rejects(new ClaudeCompiler({ client: cut.client }).compile({ userText: 'x' }), /cut off/);
    const bad = fakeClient(() => ({ ...answer({}), content: [{ type: 'text', text: 'not json' }] }));
    await assert.rejects(new ClaudeCompiler({ client: bad.client }).compile({ userText: 'x' }), AuthorError);
  });

  it('turns API errors into plain messages', async () => {
    const failing = {
      beta: { messages: { create: async () => { throw new Anthropic.APIConnectionError({ message: 'down' }); } } },
    } as unknown as Pick<Anthropic, 'beta'>;
    await assert.rejects(new ClaudeCompiler({ client: failing }).compile({ userText: 'x' }), /Could not reach the Claude API/);
    assert.match(describeApiError(new Anthropic.AnthropicError('Could not resolve authentication method')), /Set ANTHROPIC_API_KEY/);
    assert.match(describeApiError(new Error('Could not resolve authentication method. Expected one of apiKey')), /^No Claude API credentials found/);
  });
});
