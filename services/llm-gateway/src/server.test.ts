import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GatewayClient, LlmError, type LlmClient, type LlmRequest, type LlmResponse, type LlmTask } from '@chainwright/llm';
import type { Routing } from './models.js';
import { createGateway, MAX_BODY_BYTES, type CallLog } from './server.js';

const TOKEN = 'gateway-test-token-0123456789';

/** A provider that answers from a function and records what it was asked. */
function scripted(name: string, answer: (r: LlmRequest) => Partial<LlmResponse> | Error): LlmClient & { asked: LlmRequest[] } {
  const asked: LlmRequest[] = [];
  return {
    asked,
    provider: name,
    label: name,
    model: `${name}-model`,
    complete: async (r) => {
      asked.push(r);
      const a = answer(r);
      if (a instanceof Error) throw a;
      return { text: 'ok', stop: 'end', provider: name, model: `${name}-model`, usage: { inputTokens: 5, outputTokens: 2 }, ...a };
    },
  };
}

const request = (task: LlmTask = 'author', extra: Partial<LlmRequest> = {}): LlmRequest => ({
  task,
  system: 'SECRET-SYSTEM-PROMPT',
  messages: [{ role: 'user', content: 'SECRET-USER-TEXT' }],
  ...extra,
});

describe('LLM gateway server', () => {
  let server: Server;
  let url: string;
  const logs: CallLog[] = [];
  let failNext: Error | undefined;
  const author = scripted('author-provider', () => ({ text: '{"a":1}', replay: [{ type: 'thinking', signature: 's' }] }));
  const fallback = scripted('default-provider', () => {
    const e = failNext;
    failNext = undefined;
    return e ?? {};
  });
  const routing: Routing = {
    clientFor: (task) => (task === 'author' ? author : fallback),
    describe: () => [],
  };

  before(async () => {
    server = createGateway({ token: TOKEN, routing, log: (e) => logs.push(e) });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((ok) => server.close(() => ok())));

  const post = (body: unknown, token: string | null = TOKEN, raw = false) =>
    fetch(`${url}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: raw ? (body as string) : JSON.stringify(body),
    });

  it('answers health checks without a token', async () => {
    const res = await fetch(`${url}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  it('routes by task and returns the provider response unchanged, replay included', async () => {
    const res = await post(request('author'));
    assert.equal(res.status, 200);
    const body = (await res.json()) as LlmResponse;
    assert.equal(body.provider, 'author-provider');
    assert.deepEqual(body.replay, [{ type: 'thinking', signature: 's' }]);
    assert.deepEqual(author.asked.at(-1), request('author'));

    const heal = (await (await post(request('heal'))).json()) as LlmResponse;
    assert.equal(heal.provider, 'default-provider');
  });

  it('logs task, provider, model, status and tokens, never the prompt', async () => {
    logs.length = 0;
    await post(request('triage'));
    assert.equal(logs.length, 1);
    const entry = logs[0];
    assert.equal(entry?.task, 'triage');
    assert.equal(entry?.provider, 'default-provider');
    assert.equal(entry?.status, 200);
    assert.equal(entry?.inputTokens, 5);
    assert.ok(!JSON.stringify(logs).includes('SECRET'), 'no prompt text in the log');
  });

  it('refuses a missing or wrong token', async () => {
    for (const token of [null, 'wrong-token']) {
      const res = await post(request(), token);
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: { code: 'unauthorized', message: 'Missing or wrong gateway token. Send Authorization: Bearer <CW_GATEWAY_TOKEN> or your project token.' } });
    }
  });

  it('explains requests that are not valid', async () => {
    let res = await post('{not json', TOKEN, true);
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /not JSON/);

    res = await post({ task: 'chat', system: '', messages: [] });
    assert.equal(res.status, 400);
    const message = ((await res.json()) as { error: { code: string; message: string } }).error;
    assert.equal(message.code, 'invalid_request');
    assert.match(message.message, /^The request is not a valid LLM request: task: .*; messages: /);

    res = await post(request('author', { maxTokens: -1 }));
    assert.equal(res.status, 400);

    res = await post(request('author', { system: 'x'.repeat(MAX_BODY_BYTES) }));
    assert.equal(res.status, 413);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /larger than 5 MB/);

    assert.equal((await fetch(`${url}/v1/other`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${url}/v1/complete`)).status, 405);
  });

  it('passes provider errors on with their code; credential problems say they are on the gateway', async () => {
    failNext = new LlmError('rate_limit', 'The Claude API rate limit was reached. Wait a moment and try again.', 'claude');
    let res = await post(request('heal'));
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: { code: 'rate_limit', message: 'The Claude API rate limit was reached. Wait a moment and try again.' } });

    failNext = new LlmError('no_credentials', 'No Claude API credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.', 'claude');
    res = await post(request('heal'));
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'no_credentials');
    assert.match(body.error.message, /Set ANTHROPIC_API_KEY.*This is set on the LLM gateway, not on your machine\./);

    failNext = new Error('unexpected');
    res = await post(request('heal'));
    assert.equal(res.status, 502);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'provider');
  });

  it('works end to end with GatewayClient, including errors', async () => {
    const client = new GatewayClient({ url, token: TOKEN });
    const res = await client.complete(request('author'));
    assert.equal(res.text, '{"a":1}');
    failNext = new LlmError('rate_limit', 'Slow down.', 'claude');
    await assert.rejects(client.complete(request('heal')), (e: unknown) => e instanceof LlmError && e.code === 'rate_limit' && e.message === 'Slow down.');
    await assert.rejects(new GatewayClient({ url, token: 'wrong' }).complete(request()), /rejected the gateway token/);
  });
});
