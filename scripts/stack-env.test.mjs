import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fillEnv, randomValue } from './stack-env.mjs';

const example = readFileSync(new URL('../deploy/compose/.env.example', import.meta.url), 'utf8');

describe('npm run stack:env', () => {
  it('replaces every CHANGE_ME in .env.example and sets the bootstrap token, keeping everything else', () => {
    let n = 0;
    const env = fillEnv(example, () => `random${++n}`.padEnd(43, 'x'));
    assert.doesNotMatch(env, /=CHANGE_ME/);
    const set = Object.fromEntries(env.split('\n').filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    for (const name of ['POSTGRES_PASSWORD', 'EVIDENCE_SECRET_KEY', 'KEYCLOAK_ADMIN_PASSWORD', 'CW_STUDIO_SESSION_SECRET', 'CW_GATEWAY_TOKEN', 'CW_BOOTSTRAP_TOKEN']) {
      assert.match(set[name] ?? '', /^random\d+x+$/, name);
    }
    assert.equal(set.POSTGRES_USER, 'chainwright');
    assert.equal(set.NVIDIA_API_KEY, undefined, 'provider keys stay commented out');
    assert.equal(env.split('\n').length, example.split(/\r?\n/).length, 'no lines added or removed');
  });

  it('makes values long enough for every setting', () => {
    const v = randomValue();
    assert.match(v, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(v, randomValue());
  });
});
