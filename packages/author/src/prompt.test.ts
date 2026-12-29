import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow } from '@chainwright/flow-schema';
import { buildStepPrompt } from './prompt.js';

describe('the step prompt', () => {
  it('gives the model the expected result a tester wrote, so it becomes checks (build plan 15.1)', () => {
    const { flow } = parseFlow('flow: Balance\nid: test.balance\nsteps:\n  - id: check\n    channel: db\n    name: The balance goes down\n    intent: Read the wallet balance\n    expected: "The balance is   500 less\n      than before"\n');
    assert.ok(flow);
    const prompt = buildStepPrompt({ flow, phase: 'steps', index: 0, available: { envKeys: [], secretNames: [], dataColumns: [] }, grounding: {} });
    assert.match(prompt, /\n  intent: Read the wallet balance\n  expected result: The balance is 500 less than before\n/);
    const without = parseFlow('flow: B\nid: test.b\nsteps:\n  - id: check\n    channel: db\n    intent: Read it\n').flow;
    assert.ok(without);
    assert.doesNotMatch(buildStepPrompt({ flow: without, phase: 'steps', index: 0, available: { envKeys: [], secretNames: [], dataColumns: [] }, grounding: {} }), /expected result/);
  });
});
