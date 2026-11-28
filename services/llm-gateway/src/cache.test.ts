import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LlmClient, LlmRequest, LlmResponse } from '@chainwright/llm';
import { createCache } from './cache.js';

const client = (model: string): LlmClient => ({ provider: 'p', label: 'P', model, complete: async () => answer() });
const req = (content: string): LlmRequest => ({ task: 'author', system: 's', messages: [{ role: 'user', content }] });
const answer = (stop: LlmResponse['stop'] = 'end'): LlmResponse => ({ text: 't', stop, provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } });

describe('response cache', () => {
  it('keys on project, route and the whole request', () => {
    const cache = createCache();
    const k = cache.key('a', client('m1'), req('x'));
    assert.equal(cache.key('a', client('m1'), req('x')), k);
    assert.notEqual(cache.key('b', client('m1'), req('x')), k);
    assert.notEqual(cache.key('a', client('m2'), req('x')), k);
    assert.notEqual(cache.key('a', client('m1'), req('y')), k);
  });

  it('returns answers until they expire, and keeps only complete ones', () => {
    const cache = createCache({ ttlSeconds: 10 });
    cache.set('k', answer(), 0);
    assert.ok(cache.get('k', 9_999));
    assert.equal(cache.get('k', 10_000), undefined);
    cache.set('cut', answer('max_tokens'), 0);
    cache.set('refused', answer('refusal'), 0);
    assert.equal(cache.size, 0);
  });

  it('drops the least recently used answer when full', () => {
    const cache = createCache({ maxEntries: 2 });
    cache.set('a', answer(), 0);
    cache.set('b', answer(), 0);
    cache.get('a', 1);
    cache.set('c', answer(), 2);
    assert.ok(cache.get('a', 3));
    assert.equal(cache.get('b', 3), undefined);
    assert.ok(cache.get('c', 3));
  });
});
