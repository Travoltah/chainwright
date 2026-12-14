import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SECURITY_HEADERS } from './security-headers.ts';

describe('studio security headers', () => {
  const get = (key: string): string | undefined => SECURITY_HEADERS.find((h) => h.key === key)?.value;

  it('refuses to be shown in a frame on any site', () => {
    assert.match(get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(get('X-Frame-Options'), 'DENY');
  });

  it('stops content sniffing and keeps addresses out of the Referer sent to other sites', () => {
    assert.equal(get('X-Content-Type-Options'), 'nosniff');
    assert.equal(get('Referrer-Policy'), 'same-origin');
  });

  it('sends each header once', () => {
    const keys = SECURITY_HEADERS.map((h) => h.key.toLowerCase());
    assert.equal(new Set(keys).size, keys.length);
  });
});
