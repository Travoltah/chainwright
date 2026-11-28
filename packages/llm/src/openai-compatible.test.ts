import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { OpenAiCompatibleProvider } from './openai-compatible.js';
import { LlmError, type LlmRequest } from './types.js';

interface Seen {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

const SCHEMA = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
const request = (extra: Partial<LlmRequest> = {}): LlmRequest => ({
  task: 'author',
  system: 'You compile steps.',
  messages: [{ role: 'user', content: 'hello' }],
  ...extra,
});

async function readBody(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text;
}

/** A small OpenAI-compatible server on a real port; `reply` decides each answer. */
describe('OpenAiCompatibleProvider', () => {
  let server: Server;
  let base: string;
  const seen: Seen[] = [];
  let reply: () => { status: number; body: unknown } = () => ({ status: 200, body: {} });

  before(async () => {
    server = createServer(async (req, res) => {
      const text = await readBody(req);
      seen.push({ path: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(text) as Record<string, unknown> });
      const r = reply();
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
  });
  after(() => new Promise<void>((ok) => server.close(() => ok())));

  const completion = (content: string | null, extra: Record<string, unknown> = {}) => ({
    model: 'qwen3-served',
    choices: [{ finish_reason: 'stop', message: { content, refusal: null }, ...extra }],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
  });

  it('sends a Chat Completions request with the system prompt, JSON schema and key', async () => {
    reply = () => ({ status: 200, body: completion('{"a":"b"}') });
    const llm = new OpenAiCompatibleProvider({ baseUrl: base, model: 'qwen3', apiKey: 'test-key' });
    const res = await llm.complete(
      request({
        json: { name: 'step', schema: SCHEMA },
        effort: 'max',
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: '{"a":"x"}', replay: [{ type: 'thinking' }] },
          { role: 'user', content: 'fix it' },
        ],
      }),
    );
    const s = seen.at(-1);
    assert.equal(s?.path, '/v1/chat/completions');
    assert.equal(s?.auth, 'Bearer test-key');
    assert.equal(s?.body.model, 'qwen3');
    assert.equal(s?.body.max_tokens, 16000);
    assert.deepEqual(s?.body.messages, [
      { role: 'system', content: 'You compile steps.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '{"a":"x"}' },
      { role: 'user', content: 'fix it' },
    ]);
    assert.deepEqual(s?.body.response_format, { type: 'json_schema', json_schema: { name: 'step', schema: SCHEMA, strict: true } });
    assert.equal('reasoning_effort' in (s?.body ?? {}), false, 'effort is not sent');

    assert.deepEqual(res, {
      text: '{"a":"b"}',
      stop: 'end',
      provider: 'openai-compatible',
      model: 'qwen3-served',
      usage: { inputTokens: 12, outputTokens: 3 },
    });
  });

  it('sends no authorization header without a key, and no response_format without a schema', async () => {
    reply = () => ({ status: 200, body: completion('hi') });
    await new OpenAiCompatibleProvider({ baseUrl: base, model: 'm' }).complete(request());
    assert.equal(seen.at(-1)?.auth, undefined);
    assert.equal('response_format' in (seen.at(-1)?.body ?? {}), false);
  });

  it('reports refusals and truncation', async () => {
    const llm = new OpenAiCompatibleProvider({ baseUrl: base, model: 'm' });
    reply = () => ({ status: 200, body: completion(null, { message: { content: null, refusal: 'No.' } }) });
    assert.equal((await llm.complete(request())).stop, 'refusal');
    reply = () => ({ status: 200, body: completion('', { finish_reason: 'content_filter' }) });
    assert.equal((await llm.complete(request())).stop, 'refusal');
    reply = () => ({ status: 200, body: completion('{"a', { finish_reason: 'length' }) });
    assert.equal((await llm.complete(request())).stop, 'max_tokens');
  });

  it('explains HTTP errors in plain words', async () => {
    const llm = new OpenAiCompatibleProvider({ baseUrl: base, model: 'qwen3' });
    const cases: [number, unknown, string, RegExp][] = [
      [401, { error: { message: 'Incorrect API key provided.' } }, 'auth', /rejected the credentials: Incorrect API key provided\. Check OPENAI_API_KEY/],
      [404, { error: { message: 'model not found' } }, 'not_found', /has no model "qwen3".*Check --model and --base-url/],
      [429, { error: 'slow down' }, 'rate_limit', /rate limit was reached/],
      [400, { error: { message: 'bad schema' } }, 'bad_request', /did not accept the request: bad schema/],
      [500, 'boom', 'provider', /returned an error \(500\): boom/],
    ];
    for (const [status, body, code, message] of cases) {
      reply = () => ({ status, body });
      await assert.rejects(llm.complete(request()), (e: unknown) => {
        assert.ok(e instanceof LlmError);
        assert.equal(e.code, code);
        assert.match(e.message, message);
        assert.match(e.message, /^The model server at 127\.0\.0\.1:\d+/);
        return true;
      });
    }
    reply = () => ({ status: 200, body: '<html>not an API</html>' });
    await assert.rejects(llm.complete(request()), /not JSON\. Check that --base-url points at an OpenAI-compatible API/);
    reply = () => ({ status: 200, body: { choices: [] } });
    await assert.rejects(llm.complete(request()), /returned no answer/);
  });

  it('explains a server that cannot be reached, a timeout and a bad URL', async () => {
    const closed = new OpenAiCompatibleProvider({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm' });
    await assert.rejects(closed.complete(request()), (e: unknown) => e instanceof LlmError && e.code === 'connection' && /Could not reach http:\/\/127\.0\.0\.1:1\/v1\/chat\/completions/.test(e.message));
    const slow = new OpenAiCompatibleProvider({
      baseUrl: base,
      model: 'm',
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_ok, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal?.reason))),
    });
    await assert.rejects(slow.complete(request()), /did not answer within 0 s/);
    assert.throws(() => new OpenAiCompatibleProvider({ baseUrl: 'localhost:11434', model: 'm' }), /is not a URL/);
  });

  it('asks for a JSON object, with the schema in the prompt, in object mode', async () => {
    reply = () => ({ status: 200, body: completion('{"a":"b"}') });
    const llm = new OpenAiCompatibleProvider({ baseUrl: base, model: 'openai/gpt-oss-120b', apiKey: 'nvapi-x', apiKeyName: 'NVIDIA_API_KEY', jsonMode: 'object' });
    await llm.complete(request({ json: { name: 'step', schema: SCHEMA } }));
    const body = seen.at(-1)?.body as { response_format: unknown; messages: { content: string }[] };
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.match(body.messages[0]?.content ?? '', /^You compile steps\.\n\nAnswer with one JSON object, and nothing else, that matches this JSON Schema:\n\{"type":"object"/);
    assert.equal(seen.at(-1)?.auth, 'Bearer nvapi-x');
  });

  it('falls back to a JSON object when the server rejects a strict schema, and remembers it', async () => {
    const before = seen.length;
    let calls = 0;
    reply = () => (++calls === 1 ? { status: 400, body: { error: { message: 'response_format json_schema is not supported' } } } : { status: 200, body: completion('{"a":"b"}') });
    const llm = new OpenAiCompatibleProvider({ baseUrl: base, model: 'm' });
    assert.equal((await llm.complete(request({ json: { name: 'step', schema: SCHEMA } }))).text, '{"a":"b"}');
    await llm.complete(request({ json: { name: 'step', schema: SCHEMA } }));
    const formats = seen.slice(before).map((s) => (s.body.response_format as { type: string }).type);
    assert.deepEqual(formats, ['json_schema', 'json_object', 'json_object']);

    reply = () => ({ status: 400, body: { error: { message: 'bad' } } });
    await assert.rejects(new OpenAiCompatibleProvider({ baseUrl: base, model: 'm' }).complete(request()), /did not accept the request: bad/, 'no fallback without a JSON request');
  });

  it('says plainly when the server has retired the model', async () => {
    reply = () => ({ status: 410, body: { type: 'about:blank', title: 'Gone', status: 410, detail: "The model 'openai/gpt-oss-120b' has reached its end of life on 2026-09-03T08:00:00Z and is no longer available." } });
    await assert.rejects(
      new OpenAiCompatibleProvider({ baseUrl: base, model: 'openai/gpt-oss-120b' }).complete(request()),
      (e: Error & { code?: string }) =>
        e.code === 'not_found' && /no longer offers model "openai\/gpt-oss-120b": The model .* end of life on 2026-09-03.*\. Choose another model/.test(e.message),
    );
  });

  it('removes a trailing end-of-turn marker and names the right key in errors', async () => {
    reply = () => ({ status: 200, body: completion('{"a":"b"} <|return|>') });
    assert.equal((await new OpenAiCompatibleProvider({ baseUrl: base, model: 'm' }).complete(request())).text, '{"a":"b"}');
    reply = () => ({ status: 401, body: { error: { message: 'Unauthorized' } } });
    await assert.rejects(new OpenAiCompatibleProvider({ baseUrl: base, model: 'm', apiKeyName: 'NVIDIA_API_KEY' }).complete(request()), /Check NVIDIA_API_KEY\./);
  });
});
