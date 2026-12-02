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

  it('lists every problem at once', () => {
    assert.throws(
      () => loadConfig({ CW_WORKER_QUEUES: 'flows,nope' }),
      (e: unknown) => e instanceof OrchestratorConfigError && e.problems.length === 3 && /unknown queue\(s\): nope/.test(e.message),
    );
  });
});
