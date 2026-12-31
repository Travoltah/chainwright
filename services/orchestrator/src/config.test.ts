import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, OrchestratorConfigError } from './config.js';

const base = { CW_DB_USER: 'chainwright', CW_DB_PASSWORD: 'local-test-only' };

describe('orchestrator settings', () => {
  it('reads the flows folder for scheduled runs as an absolute path, and leaves it out when unset', () => {
    assert.equal(loadConfig({ ...base, CW_FLOWS_ROOT: 'examples' }).flowsRoot, resolve('examples'));
    assert.equal(loadConfig(base).flowsRoot, undefined);
    assert.equal(loadConfig({ ...base, CW_FLOWS_ROOT: '  ' }).flowsRoot, undefined);
    assert.equal(loadConfig({ ...base, CW_REPOS_DIR: 'data/repos' }).reposDir, resolve('data/repos'));
    assert.equal(loadConfig(base).reposDir, undefined);
  });

  it('reads the LLM gateway for healing by meaning, and needs its token (build plan 12.3c)', () => {
    assert.deepEqual(loadConfig({ ...base, CW_GATEWAY_URL: 'http://llm-gateway:8090/', CW_GATEWAY_TOKEN: 'a'.repeat(24) }).gateway, {
      url: 'http://llm-gateway:8090',
      token: 'a'.repeat(24),
    });
    assert.equal(loadConfig(base).gateway, undefined);
    assert.throws(
      () => loadConfig({ ...base, CW_GATEWAY_URL: 'llm-gateway' }),
      (e: unknown) => e instanceof OrchestratorConfigError && /CW_GATEWAY_URL is "llm-gateway"/.test(e.message) && /CW_GATEWAY_TOKEN is not/.test(e.message),
    );
  });

  it('lists every problem at once', () => {
    assert.throws(
      () => loadConfig({ CW_WORKER_QUEUES: 'flows,nope' }),
      (e: unknown) => e instanceof OrchestratorConfigError && e.problems.length === 3 && /unknown queue\(s\): nope/.test(e.message),
    );
  });

  it('reads where flow secrets come from: the folder, or Vault (build plan 23.1a)', () => {
    assert.deepEqual(loadConfig({ ...base, CW_SECRETS_DIR: '/run/secrets' }).secrets, { provider: 'folder', dir: '/run/secrets' });
    assert.equal(loadConfig(base).secrets, undefined);
    assert.deepEqual(loadConfig({ ...base, CW_SECRETS_PROVIDER: 'vault', CW_VAULT_ADDR: 'http://vault:8200', CW_VAULT_TOKEN_FILE: '/vault/token' }).secrets, {
      provider: 'vault',
      vault: { address: 'http://vault:8200', tokenFile: '/vault/token', mount: 'secret', path: 'chainwright' },
    });
    assert.throws(
      () => loadConfig({ ...base, CW_SECRETS_PROVIDER: 'vault' }),
      (e: unknown) => e instanceof OrchestratorConfigError && /CW_VAULT_ADDR is not set/.test(e.message),
    );
  });
});
