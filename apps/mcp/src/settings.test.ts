import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_API_URL, readSettings, SettingsError } from './settings.js';

describe('MCP server settings', () => {
  it('reads the API address and token, defaulting the address', () => {
    assert.deepEqual(readSettings({ CW_TOKEN: ' cwt_abc ' }), { url: DEFAULT_API_URL, token: 'cwt_abc' });
    assert.deepEqual(readSettings({ CW_API_URL: 'https://cw.example.com/', CW_TOKEN: 'cwt_abc' }), { url: 'https://cw.example.com', token: 'cwt_abc' });
  });

  it('explains a missing token without echoing anything secret', () => {
    assert.throws(() => readSettings({}), (err: unknown) => err instanceof SettingsError && /CW_TOKEN is not set/.test(err.message));
  });

  it('refuses addresses that are not http, or that carry credentials', () => {
    assert.throws(() => readSettings({ CW_API_URL: 'not a url', CW_TOKEN: 't' }), /not an address/);
    assert.throws(() => readSettings({ CW_API_URL: 'ftp://host', CW_TOKEN: 't' }), /http:\/\/ or https:\/\//);
    assert.throws(() => readSettings({ CW_API_URL: 'http://me:pw@host', CW_TOKEN: 't' }), (err: unknown) => err instanceof Error && /must not contain a user name/.test(err.message) && !err.message.includes('pw'));
  });
});
