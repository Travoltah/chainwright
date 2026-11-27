import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { ClaudeProvider, describeClaudeError } from './claude.js';
import { LlmError, type LlmRequest } from './types.js';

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

const claudeAnswer = (text: string, extra: Record<string, unknown> = {}) => ({
  model: 'claude-opus-5-5',
  stop_reason: 'end_turn',
  stop_details: null,
  content: [
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'text', text },
  ],
  usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 7 },
  ...extra,
});

const SCHEMA = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
const request = (extra: Partial<LlmRequest> = {}): LlmRequest => ({
  task: 'author',
  system: 'You compile steps.',
  messages: [{ role: 'user', content: 'hello' }],
  ...extra,
});

describe('ClaudeProvider', () => {
  it('sends a structured, cached request with refusal fallback and reads the answer', async () => {
    const { client, calls } = fakeClaude(() => claudeAnswer('{"a":"b"}'));
    const claude = new ClaudeProvider({ client });
    const res = await claude.complete(request({ json: { name: 'x', schema: SCHEMA }, effort: 'high' }));

    const p = calls[0];
    assert.equal(p?.model, 'claude-opus-5-5');
    assert.equal(p?.max_tokens, 16000);
    assert.deepEqual(p?.betas, ['server-side-fallback-2026-07-01']);
    assert.equal(p?.fallbacks, 'default');
    assert.deepEqual(p?.output_config, { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } });
    assert.deepEqual(p?.system, [{ type: 'text', text: 'You compile steps.', cache_control: { type: 'ephemeral' } }]);
    assert.equal('thinking' in (p ?? {}), false, 'thinking is left to the model default (adaptive)');
    assert.deepEqual(p?.messages, [{ role: 'user', content: 'hello' }]);

    assert.equal(res.text, '{"a":"b"}');
    assert.equal(res.stop, 'end');
    assert.equal(res.provider, 'claude');
    assert.equal(res.model, 'claude-opus-5-5');
    assert.deepEqual(res.usage, { inputTokens: 100, outputTokens: 7 }, 'cached input counts as input');
    assert.ok(Array.isArray(res.replay));
  });

  it('leaves output_config out when nothing is asked of it', async () => {
    const { client, calls } = fakeClaude(() => claudeAnswer('hi'));
    await new ClaudeProvider({ client, model: 'claude-sonnet-5-5' }).complete(request({ maxTokens: 500 }));
    assert.equal('output_config' in (calls[0] ?? {}), false);
    assert.equal(calls[0]?.model, 'claude-sonnet-5-5');
    assert.equal(calls[0]?.max_tokens, 500);
  });

  it('passes an earlier assistant turn back unchanged when it has the replay, as text when not', async () => {
    const { client, calls } = fakeClaude(() => claudeAnswer('{}'));
    const claude = new ClaudeProvider({ client });
    const first = await claude.complete(request());
    await claude.complete(
      request({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: first.text, replay: first.replay },
          { role: 'user', content: 'again' },
          { role: 'assistant', content: 'from another provider' },
          { role: 'user', content: 'last' },
        ],
      }),
    );
    const messages = calls[1]?.messages ?? [];
    assert.deepEqual(messages[1], { role: 'assistant', content: first.replay });
    assert.deepEqual(messages[3], { role: 'assistant', content: 'from another provider' });
  });

  it('reports refusals with their category, and truncation', async () => {
    const refusal = fakeClaude(() => claudeAnswer('', { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: '' } }));
    const r = await new ClaudeProvider({ client: refusal.client }).complete(request());
    assert.equal(r.stop, 'refusal');
    assert.equal(r.refusalCategory, 'cyber');
    const cut = fakeClaude(() => claudeAnswer('{"a', { stop_reason: 'max_tokens' }));
    assert.equal((await new ClaudeProvider({ client: cut.client }).complete(request())).stop, 'max_tokens');
  });

  it('turns API errors into LlmErrors with plain messages', async () => {
    const failing = {
      beta: { messages: { create: async () => { throw new Anthropic.APIConnectionError({ message: 'down' }); } } },
    } as unknown as Pick<Anthropic, 'beta'>;
    await assert.rejects(new ClaudeProvider({ client: failing }).complete(request()), (e: unknown) => {
      assert.ok(e instanceof LlmError);
      assert.equal(e.code, 'connection');
      assert.equal(e.provider, 'claude');
      assert.match(e.message, /Could not reach the Claude API/);
      return true;
    });
    assert.deepEqual(describeClaudeError(new Anthropic.AnthropicError('Could not resolve authentication method')).code, 'no_credentials');
    assert.match(describeClaudeError(new Error('Could not resolve authentication method. Expected one of apiKey')).message, /^No Claude API credentials found/);
    assert.equal(describeClaudeError(new Error('something else')).message, 'something else');
  });
});
