import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OpenAiCompatibleEmbedder } from './openai-compatible.js';
import { LlmError } from './types.js';

/** A fetch that answers once with `status` and `body`, remembering what it was sent. */
function stub(status: number, body: unknown): { fetch: typeof fetch; seen: { url: string; auth: string | null; body: unknown }[] } {
  const seen: { url: string; auth: string | null; body: unknown }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(url), auth: headers.get('authorization'), body: JSON.parse(String(init?.body)) });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: fn, seen };
}

describe('OpenAiCompatibleEmbedder', () => {
  it('posts the texts to /embeddings and returns the vectors in input order', async () => {
    const s = stub(200, {
      model: 'nomic-embed-text',
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
      usage: { prompt_tokens: 7, total_tokens: 7 },
    });
    const embedder = new OpenAiCompatibleEmbedder({ baseUrl: 'http://ollama:11434/v1/', model: 'nomic-embed-text', apiKey: 'k-123', fetch: s.fetch });
    const answer = await embedder.embed({ task: 'heal', inputs: ['a', 'b'] });
    assert.deepEqual(answer, { vectors: [[1, 0], [0, 1]], provider: 'openai-compatible', model: 'nomic-embed-text', usage: { inputTokens: 7 } });
    assert.equal(s.seen[0]?.url, 'http://ollama:11434/v1/embeddings');
    assert.equal(s.seen[0]?.auth, 'Bearer k-123');
    assert.deepEqual(s.seen[0]?.body, { model: 'nomic-embed-text', input: ['a', 'b'] });
  });

  it('refuses an answer without one vector of numbers per text', async () => {
    const s = stub(200, { data: [{ index: 0, embedding: [1, 'x'] }] });
    const embedder = new OpenAiCompatibleEmbedder({ baseUrl: 'http://x/v1', model: 'm', fetch: s.fetch });
    await assert.rejects(embedder.embed({ task: 'heal', inputs: ['a', 'b'] }), /did not return one vector of numbers per text \(2 sent, 1 returned\)/);
  });

  it('explains provider errors in plain words, with a code callers can act on', async () => {
    const cases: [number, string, RegExp][] = [
      [401, 'auth', /rejected the credentials: bad key\. Check OPENAI_KEY\./],
      [404, 'not_found', /has no model "m" \(or no \/embeddings\)/],
      [429, 'rate_limit', /rate limit was reached/],
      [500, 'provider', /returned an error \(500\)/],
    ];
    for (const [status, code, message] of cases) {
      const s = stub(status, { error: { message: 'bad key' } });
      const embedder = new OpenAiCompatibleEmbedder({ baseUrl: 'http://x/v1', model: 'm', apiKeyName: 'OPENAI_KEY', fetch: s.fetch });
      await assert.rejects(embedder.embed({ task: 'heal', inputs: ['a'] }), (e: unknown) => e instanceof LlmError && e.code === code && message.test(e.message));
    }
  });

  it('refuses an address that is not a URL', () => {
    assert.throws(() => new OpenAiCompatibleEmbedder({ baseUrl: 'ollama', model: 'm' }), /"ollama" is not a URL/);
  });
});
