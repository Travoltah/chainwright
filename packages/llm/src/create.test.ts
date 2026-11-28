import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClaudeProvider } from './claude.js';
import { createLlmClient } from './create.js';
import { GatewayClient } from './gateway.js';
import { OpenAiCompatibleProvider } from './openai-compatible.js';

describe('createLlmClient', () => {
  it('defaults to Claude with the default model', () => {
    const llm = createLlmClient({}, {});
    assert.ok(llm instanceof ClaudeProvider);
    assert.equal(llm.model, 'claude-opus-5-5');
    assert.equal(createLlmClient({ provider: 'claude', model: 'claude-sonnet-5-5' }, {}).model, 'claude-sonnet-5-5');
  });

  it('builds an OpenAI-compatible client from a base URL and model, with the key from the environment', () => {
    const llm = createLlmClient({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'qwen3' }, { OPENAI_API_KEY: 'k' });
    assert.ok(llm instanceof OpenAiCompatibleProvider);
    assert.equal(llm.model, 'qwen3');
    assert.equal(llm.label, 'The model server at localhost:11434');
  });

  it('sends everything through the gateway when one is given, with its token from the environment', () => {
    const llm = createLlmClient({ gateway: 'http://localhost:8090' }, { CW_GATEWAY_TOKEN: 'x'.repeat(24) });
    assert.ok(llm instanceof GatewayClient);
    assert.equal(llm.label, 'The LLM gateway at localhost:8090');
    assert.throws(
      () => createLlmClient({ gateway: 'http://localhost:8090', provider: 'claude', model: 'm' }, {}),
      /chooses the provider and model for each task, so leave out the provider, model and base URL/,
    );
  });

  it('names the project to the gateway, and only to the gateway', async () => {
    let sent: Headers | undefined;
    const fake = (async (_url: string, init: RequestInit) => {
      sent = new Headers(init.headers);
      return new Response(JSON.stringify({ text: 'ok', stop: 'end', provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } }));
    }) as unknown as typeof fetch;
    await new GatewayClient({ url: 'http://localhost:8090', token: 't', project: 'payments', fetch: fake }).complete({ task: 'author', system: 's', messages: [{ role: 'user', content: 'u' }] });
    assert.equal(sent?.get('x-chainwright-project'), 'payments');
    assert.throws(() => createLlmClient({ project: 'payments' }, {}), /A project is only used with the LLM gateway/);
  });

  it('refuses settings that cannot work, saying what to add', () => {
    assert.throws(() => createLlmClient({ provider: 'openai-compatible', model: 'qwen3' }, {}), /needs a base URL and a model/);
    assert.throws(() => createLlmClient({ provider: 'openai-compatible', baseUrl: 'http://x/v1' }, {}), /needs a base URL and a model/);
    assert.throws(() => createLlmClient({ baseUrl: 'http://x/v1' }, {}), /only used with the openai-compatible provider.*ANTHROPIC_BASE_URL/);
  });
});
