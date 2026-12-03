import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { draftBranch } from './flow-pull-requests.js';

describe('branches for studio saves', () => {
  it("names the branch after the person and the file, with a short random end so a new one never clashes", () => {
    assert.match(draftBranch({ name: 'Ann Müller', actor: 'user:9b1c' }, 'payments/cash-out.flow.yaml'), /^chainwright\/ann-muller\/payments-cash-out-[0-9a-f]{4}$/);
    assert.match(draftBranch({ actor: 'token:6f1c2a3b-0000-4000-8000-000000000000' }, 'a.flow.yml'), /^chainwright\/token-6f1c2a3b\/a-[0-9a-f]{4}$/);
    assert.match(draftBranch({ actor: 'bootstrap' }, 'Smoke Tests/Ping!.flow.yaml'), /^chainwright\/bootstrap\/smoke-tests-ping-[0-9a-f]{4}$/);
    assert.match(draftBranch({ name: '***', actor: 'user:x' }, '__.flow.yaml'), /^chainwright\/x\/x-[0-9a-f]{4}$/);
    const long = draftBranch({ name: 'A'.repeat(80), actor: 'user:x' }, `${'b'.repeat(90)}.flow.yaml`);
    assert.ok(long.length <= 'chainwright/'.length + 30 + 1 + 50 + 5, long);
  });
});
