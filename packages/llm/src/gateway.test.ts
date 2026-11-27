import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GatewayClient } from './gateway.js';
import { LlmError, type LlmRequest, type LlmResponse } from './types.js';

const request: LlmRequest = { task: 'author', system: 's', messages: [{ role: 'user', content: 'hello' }] };
const response: LlmResponse = {
  text: '{}',
  stop: 'end',
  provider: 'claude',
  model: 'claude-opus-5-5',
  usage: { inputTokens: 3, outputTokens: 1 },
  replay: [{ type: 'text', text: '{}' }],
};

describe('GatewayClient', () => {
  let server: Server;
  let url: string;
  let seen: { path: string; auth: string | undefined; body: unknown } | undefined;
  let reply: () => { status: number; body: string } = () => ({ status: 200, body: JSON.stringify(response) });

  before(async () => {
    server = createServer((req, res) => {
      let text = '';
      req.on('data', (c) => (text += String(c)));
      req.on('end', () => {
        seen = { path: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(text) };
        const r = reply();
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(r.body);
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  after(() => new Promise<void>((ok) => server.close(() => ok())));

  it('posts the request unchanged with the token and returns the response', async () => {
    reply = () => ({ status: 200, body: JSON.stringify(response) });
    const gw = new GatewayClient({ url, token: 'gateway-token' });
    assert.equal(gw.provider, 'gateway');
    assert.match(gw.model, /^the gateway at 127\.0\.0\.1:\d+$/);
    assert.deepEqual(await gw.complete(request), response);
    assert.equal(seen?.path, '/v1/complete');
    assert.equal(seen?.auth, 'Bearer gateway-token');
    assert.deepEqual(seen?.body, request);
  });

  it('keeps the error code and message the gateway sends', async () => {
    const gw = new GatewayClient({ url, token: 't' });
    reply = () => ({ status: 429, body: JSON.stringify({ error: { code: 'rate_limit', message: 'The Claude API rate limit was reached.' } }) });
    await assert.rejects(gw.complete(request), (e: unknown) => e instanceof LlmError && e.code === 'rate_limit' && e.message === 'The Claude API rate limit was reached.');
    reply = () => ({ status: 400, body: JSON.stringify({ error: { code: 'invalid_request', message: 'messages: too small.' } }) });
    await assert.rejects(gw.complete(request), (e: unknown) => e instanceof LlmError && e.code === 'bad_request' && /too small/.test(e.message));
  });

  it('explains a wrong token, a server that is not the gateway, and an unreachable gateway', async () => {
    reply = () => ({ status: 401, body: JSON.stringify({ error: { code: 'unauthorized', message: 'x' } }) });
    await assert.rejects(new GatewayClient({ url }).complete(request), /rejected the gateway token\. Set CW_GATEWAY_TOKEN/);
    reply = () => ({ status: 200, body: '<html></html>' });
    await assert.rejects(new GatewayClient({ url }).complete(request), /not JSON \(HTTP 200\)\. Check that --gateway points at the LLM gateway/);
    await assert.rejects(
      new GatewayClient({ url: 'http://127.0.0.1:1' }).complete(request),
      (e: unknown) => e instanceof LlmError && e.code === 'connection' && /Could not reach the LLM gateway at http:\/\/127\.0\.0\.1:1\/v1\/complete/.test(e.message),
    );
    assert.throws(() => new GatewayClient({ url: 'gateway:8090' }), /is not a gateway address/);
  });
});
