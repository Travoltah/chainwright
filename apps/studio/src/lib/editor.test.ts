import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { applyDraft, authorBody, checkDraft, fileFor, flowIdFor, newFlowSource, newKey, readDraft, stepIdFor, withAnswer, type EditorDraft, type EditorStep } from './editor.ts';

const SOURCE = [
  '# Agent cash-out: the reference flow.',
  'flow: Agent cash-out',
  'id: payments.cash-out',
  'tags: [payments]',
  'setup:',
  '  - id: before',
  '    name: Note the wallet balance',
  '    channel: db',
  '    query: SELECT balance FROM wallets',
  'steps:',
  '  # Compiled from the intent by Chainwright Author (m) on 2026-12-01, confidence 0.90.',
  '  # Review it before relying on it.',
  '  - id: dial',
  '    channel: ussd',
  '    intent: Dial *123# and withdraw 500',
  '    session: "*123#"',
  '    inputs: ["2", "500"]',
  '  - id: receipt',
  '    channel: sms',
  '    intent: Wait for the SMS receipt',
  '',
].join('\n');

describe('plain-English editor (done when, logic)', () => {
  it('shows each step as a sentence with its channel, and says which ones are written', () => {
    const d = readDraft(SOURCE);
    assert.deepEqual([d.name, d.id, d.tags], ['Agent cash-out', 'payments.cash-out', ['payments']]);
    assert.deepEqual(
      d.steps.map((s) => [s.phase, s.id, s.channel, s.sentence, s.sentenceIsName, s.written]),
      [
        ['setup', 'before', 'db', 'Note the wallet balance', true, true],
        ['steps', 'dial', 'ussd', 'Dial *123# and withdraw 500', false, true],
        ['steps', 'receipt', 'sms', 'Wait for the SMS receipt', false, false],
      ],
    );
  });

  it('keeps the file exactly as it was when nothing changed', () => {
    const { source, toWrite } = applyDraft(SOURCE, readDraft(SOURCE));
    assert.equal(source, SOURCE);
    assert.deepEqual(toWrite, ['receipt'], 'a step that is only a sentence is still waiting for the Author');
  });

  it('a changed intent clears the old details and the Author comment, so the Author writes the step again', () => {
    const d = readDraft(SOURCE);
    const dial = d.steps.find((s) => s.id === 'dial');
    if (dial) dial.sentence = 'Dial *123# and withdraw 1000';
    const { source, toWrite } = applyDraft(SOURCE, d);
    const step = (parse(source) as { steps: Record<string, unknown>[] }).steps[0];
    assert.deepEqual(step, { id: 'dial', channel: 'ussd', intent: 'Dial *123# and withdraw 1000' });
    assert.doesNotMatch(source, /Compiled from the intent/);
    assert.match(source, /^# Agent cash-out: the reference flow\./, 'other comments stay');
    assert.deepEqual(toWrite, ['dial', 'receipt']);
  });

  it('keeps the spacing of inline lists and maps on lines that did not change', () => {
    const mixed = SOURCE.replace('    query: SELECT balance FROM wallets\n', '    query: SELECT balance FROM wallets\n    params: { msisdn: "254700000001" }\n');
    const d = readDraft(mixed);
    const receipt = d.steps.find((s) => s.id === 'receipt');
    if (receipt) receipt.sentence = 'Wait for the SMS receipt from MPESA';
    d.tags = ['payments', 'smoke'];
    const { source } = applyDraft(mixed, d);
    assert.match(source, /^ {4}params: \{ msisdn: "254700000001" \}$/m, 'a padded map stays padded');
    assert.match(source, /^ {4}inputs: \["2", "500"\]$/m, 'a tight list stays tight');
    assert.match(source, /^tags: \[payments, smoke\]$/m, 'changed lines use the tight style');
  });

  it('keeps every example flow byte for byte when nothing changed, and only the moved step changes when one moves', () => {
    const root = fileURLToPath(new URL('../../../examples', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.flow.yaml'));
    assert.ok(files.length >= 5, `found ${files.length} example flows`);
    for (const f of files) {
      const src = readFileSync(join(root, f), 'utf8');
      const d = readDraft(src);
      assert.equal(applyDraft(src, d).source, src, `${f} is unchanged`);
      const steps = d.steps.filter((s) => s.phase === 'steps');
      if (steps.length < 2) continue;
      const [a, b] = steps;
      const swapped = { ...d, steps: d.steps.map((s) => (s === a ? (b as EditorStep) : s === b ? (a as EditorStep) : s)) };
      const out = applyDraft(src, swapped).source;
      const lines = (t: string) => t.split('\n').sort().join('\n');
      assert.equal(lines(out), lines(src), `${f}: swapping two steps only reorders lines`);
    }
  });

  it('relabelling a hand-written step keeps its details', () => {
    const d = readDraft(SOURCE);
    const before = d.steps[0];
    if (before) before.sentence = "Note the customer's wallet balance";
    const { source } = applyDraft(SOURCE, d);
    assert.deepEqual((parse(source) as { setup: unknown[] }).setup[0], { id: 'before', name: "Note the customer's wallet balance", channel: 'db', query: 'SELECT balance FROM wallets' });
  });

  it('adds, removes and reorders steps, and changes the name, tags and description', () => {
    const d = readDraft(SOURCE);
    const receipt = d.steps.find((s) => s.id === 'receipt');
    const dial = d.steps.find((s) => s.id === 'dial');
    const added = { key: newKey(), phase: 'steps' as const, origId: null, id: 'portal', channel: 'web', sentence: 'In the agent portal, confirm the transaction is Completed', sentenceIsName: false, written: false };
    d.steps = [...d.steps.filter((s) => s.phase === 'setup'), receipt, dial, added].filter((s): s is NonNullable<typeof s> => Boolean(s));
    d.name = 'Agent cash-out, end to end';
    d.tags = ['payments', 'smoke'];
    d.description = 'Customer withdraws cash at an agent.';
    const { source, toWrite } = applyDraft(SOURCE, d);
    const flow = parse(source) as { flow: string; tags: string[]; description: string; steps: { id: string }[] };
    assert.deepEqual(flow.steps.map((s) => s.id), ['receipt', 'dial', 'portal']);
    assert.deepEqual([flow.flow, flow.tags, flow.description], ['Agent cash-out, end to end', ['payments', 'smoke'], 'Customer withdraws cash at an agent.']);
    assert.match(source, /tags: \[ payments, smoke \]|tags: \[payments, smoke\]/);
    assert.match(source, /# Compiled from the intent by Chainwright Author/, 'a moved step keeps its comment');
    assert.deepEqual(toWrite, ['receipt', 'portal']);
    const removed = readDraft(SOURCE);
    removed.steps = removed.steps.filter((s) => s.phase !== 'setup');
    assert.equal((parse(applyDraft(SOURCE, removed).source) as { setup?: unknown }).setup, undefined, 'an empty section is removed');
  });

  it('writes a new test from sentences (done when: a new test without YAML)', () => {
    const draft: EditorDraft = {
      name: 'Agent cash-out',
      id: flowIdFor('Agent cash-out', 'payments'),
      description: '',
      tags: ['payments'],
      steps: [{ key: 'a', phase: 'steps', origId: null, id: stepIdFor('Dial *123# and withdraw 500', []), channel: 'ussd', sentence: 'Dial *123# and withdraw 500', sentenceIsName: false, written: false }],
    };
    const { source, toWrite } = newFlowSource(draft);
    assert.deepEqual(parse(source), { flow: 'Agent cash-out', id: 'payments.agent-cash-out', tags: ['payments'], steps: [{ id: 'dial_123_and_withdraw_500', channel: 'ussd', intent: 'Dial *123# and withdraw 500' }] });
    assert.deepEqual(toWrite, ['dial_123_and_withdraw_500']);
    const described = newFlowSource({ ...draft, description: 'Withdraw at an agent.' }).source;
    assert.deepEqual(Object.keys(parse(described) as object), ['flow', 'id', 'description', 'tags', 'steps'], 'description and tags go after the id');
    assert.match(source, /^steps:\n {2}- id: dial_123_and_withdraw_500$/m, 'steps are written as a normal list, not inline');
    assert.equal(fileFor('payments/', 'Agent cash-out'), 'payments/agent-cash-out.flow.yaml');
    assert.equal(fileFor('', '42 things'), 'things.flow.yaml');
  });

  it('suggests unique step ids, checks the draft, and adds answers to the sentence', () => {
    assert.equal(stepIdFor('Check the wallet balance went down by 500 plus the fee', []), 'check_the_wallet_balance');
    assert.equal(stepIdFor('Check the wallet balance', ['check_the_wallet_balance']), 'check_the_wallet_balance_2');
    assert.equal(stepIdFor('500 to agent', []), 'step_500_to_agent');
    const d = readDraft(SOURCE);
    d.name = ' ';
    const last = d.steps[2];
    if (last) {
      last.sentence = '';
    }
    const problems = checkDraft(d);
    assert.match(problems['name'] ?? '', /Give the test a name/);
    assert.match(problems[last?.key ?? ''] ?? '', /Write what this step should do/);
    assert.equal(withAnswer('Check the balance went down by the fee.', 'use the tariff table fee'), 'Check the balance went down by the fee. Use the tariff table fee.');
  });

  it('asks the Author for one step, exploring only with an environment (slice 6.8b)', () => {
    const base = { file: 'web/send.flow.yaml', content: 'flow: X\n', stepId: 'open' };
    assert.deepEqual(authorBody(base), { file: 'web/send.flow.yaml', content: 'flow: X\n', stepIds: ['open'] });
    assert.deepEqual(authorBody({ ...base, environment: 'qa', explore: true }), { file: 'web/send.flow.yaml', content: 'flow: X\n', stepIds: ['open'], environment: 'qa', explore: true });
    assert.deepEqual(authorBody({ ...base, environment: 'qa', explore: false }), { file: 'web/send.flow.yaml', content: 'flow: X\n', stepIds: ['open'], environment: 'qa' });
    assert.equal('explore' in authorBody({ ...base, explore: true }), false, 'no environment, no exploring');
  });
});
