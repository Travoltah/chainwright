import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { addStep, edges, edit, layout, LANE_X, moveTo, phaseAt, readDiagram, ROW, shiftStep, stepAtOffset, stepRanges, summarise, toPhase, TOP } from './builder.ts';

const SOURCE = [
  '# Agent cash-out: the reference flow.',
  'flow: Agent cash-out',
  'id: payments.cash-out',
  'setup:',
  '  - id: before',
  '    name: Note the wallet balance',
  '    channel: db',
  '    query: SELECT balance FROM wallets WHERE msisdn = :msisdn',
  '    params: { msisdn: "254700000001" }',
  '    extract: { balance: "rows[0].balance" }',
  'steps:',
  '  # Written by hand; keep this comment.',
  '  - id: dial',
  '    channel: ussd',
  '    intent: Dial *123# and withdraw 500',
  '    session: "*123#"',
  '    inputs: ["2", "500"]',
  '  - id: receipt',
  '    channel: sms',
  '    intent: Wait for the SMS receipt',
  '  - id: balance',
  '    channel: api',
  '    intent: Check the balance went down',
  '    request: { method: GET, url: "${env.api}/balance" }',
  '    assert: { status: 200, body.balance: "lt:${before.balance}" }',
  'teardown:',
  '  - id: reverse',
  '    channel: api',
  '    intent: Reverse the withdrawal',
  '',
].join('\n');

const ids = (source: string): Record<string, string[]> => {
  const flow = parse(source) as Record<string, { id: string }[] | undefined>;
  return Object.fromEntries(['setup', 'steps', 'teardown'].map((p) => [p, (flow[p] ?? []).map((s) => s.id)]));
};

describe('visual builder: the diagram drawn from the YAML', () => {
  it('shows every step in its column, in order, with what it does', () => {
    const d = readDiagram(SOURCE);
    assert.equal(d.unreadable, null);
    assert.deepEqual(
      d.steps.map((s) => [s.phase, s.index, s.node, s.channel, s.title, s.written]),
      [
        ['setup', 0, 'before', 'db', 'Note the wallet balance', true],
        ['steps', 0, 'dial', 'ussd', 'Dial *123# and withdraw 500', true],
        ['steps', 1, 'receipt', 'sms', 'Wait for the SMS receipt', false],
        ['steps', 2, 'balance', 'api', 'Check the balance went down', true],
        ['teardown', 0, 'reverse', 'api', 'Reverse the withdrawal', false],
      ],
    );
    const [before, dial, , balance] = d.steps;
    assert.deepEqual(before?.summary, ['SELECT balance FROM wallets WHERE msisdn = :msisdn']);
    assert.deepEqual(before?.saves, ['balance']);
    assert.deepEqual(dial?.summary, ['Dial *123#, then 2, 500']);
    assert.deepEqual([balance?.summary, balance?.checks], [['GET ${env.api}/balance'], 2]);
  });

  it('places steps in columns and joins them in the order they run, with the clean-up marked', () => {
    const d = readDiagram(SOURCE);
    assert.deepEqual(layout(d.steps).slice(0, 3), [
      { node: 'before', x: LANE_X.setup, y: TOP },
      { node: 'dial', x: LANE_X.steps, y: TOP },
      { node: 'receipt', x: LANE_X.steps, y: TOP + ROW },
    ]);
    assert.deepEqual(
      edges(d.steps).map((e) => `${e.from}->${e.to}${e.always ? ' (always)' : ''}`),
      ['before->dial', 'dial->receipt', 'receipt->balance', 'balance->reverse (always)'],
    );
  });

  it('puts problems on the step they are about, with their line', () => {
    const broken = SOURCE.replace('    session: "*123#"\n', '    session: "*123#"\n    colour: blue\n');
    const d = readDiagram(broken);
    const dial = d.steps.find((s) => s.id === 'dial');
    assert.equal(dial?.errors, 1);
    const issue = d.issues.find((i) => i.level === 'error');
    assert.equal(issue?.step, 1);
    assert.equal(issue?.line, 13);
  });

  it('keeps the last good diagram when the YAML cannot be read, and says where the problem is', () => {
    const d = readDiagram('flow: x\nsteps:\n  - id: a\n   channel: api\n');
    assert.equal(d.draft, null);
    assert.match(d.unreadable ?? '', /^Line \d+: YAML/);
    assert.match(readDiagram('- just\n- a list\n').unreadable ?? '', /mapping|not a flow/);
  });

  it('summarises each channel in plain words', () => {
    assert.deepEqual(summarise({ channel: 'sms', waitFor: { to: '254700000001', contains: 'Confirmed' } }), ['Wait for an SMS to 254700000001 with "Confirmed"']);
    assert.deepEqual(summarise({ channel: 'web', actions: [{ goto: '/' }, { click: 'Sign in' }] }), ['2 actions, starting with goto']);
    assert.deepEqual(summarise({ channel: 'api', intent: 'x' }), []);
  });
});

describe('visual builder: edits in the diagram written into the YAML (done when)', () => {
  it('a step dragged lower in its column moves down in the YAML, keeping its comment and the rest of the file', () => {
    const out = edit(SOURCE, (draft, steps) => moveTo(draft, steps, 'dial', LANE_X.steps, TOP + 1.6 * ROW));
    assert.deepEqual(ids(out).steps, ['receipt', 'dial', 'balance']);
    assert.match(out, /# Written by hand; keep this comment\.\n {2}- id: dial/, 'the comment moves with its step');
    assert.match(out, /^# Agent cash-out: the reference flow\./);
    assert.match(out, /request: \{ method: GET, url: "\$\{env\.api\}\/balance" \}/, 'untouched steps keep their exact text');
  });

  it('a step dragged to another column moves to that section, and an emptied section is removed', () => {
    const out = edit(SOURCE, (draft, steps) => moveTo(draft, steps, 'before', LANE_X.steps + 20, TOP - 30));
    assert.deepEqual(ids(out), { setup: [], steps: ['before', 'dial', 'receipt', 'balance'], teardown: ['reverse'] });
    assert.equal((parse(out) as { setup?: unknown }).setup, undefined);
    const last = edit(SOURCE, (draft, steps) => moveTo(draft, steps, 'balance', LANE_X.teardown - 40, TOP + 5 * ROW));
    assert.deepEqual(ids(last).teardown, ['reverse', 'balance']);
    const toSetup = edit(SOURCE, (draft, steps) => moveTo(draft, steps, 'reverse', LANE_X.setup, TOP + 3 * ROW));
    assert.deepEqual(ids(toSetup).setup, ['before', 'reverse']);
    assert.equal(phaseAt(430), 'steps');
    assert.equal(phaseAt(440), 'teardown');
  });

  it('moves a step without dragging: up, down and to another section', () => {
    assert.deepEqual(ids(edit(SOURCE, (d, s) => shiftStep(d, s, 'balance', -1))).steps, ['dial', 'balance', 'receipt']);
    assert.deepEqual(ids(edit(SOURCE, (d, s) => shiftStep(d, s, 'dial', -1))).steps, ['dial', 'receipt', 'balance'], 'the first step stays first');
    assert.deepEqual(ids(edit(SOURCE, (d, s) => shiftStep(d, s, 'balance', 1))).teardown, ['reverse'], 'a step does not slip into the next section');
    assert.deepEqual(ids(edit(SOURCE, (d, s) => toPhase(d, s, 'dial', 'setup'))).setup, ['before', 'dial']);
    assert.deepEqual(ids(edit(SOURCE, (d, s) => toPhase(d, s, 'before', 'teardown'))), { setup: [], steps: ['dial', 'receipt', 'balance'], teardown: ['reverse', 'before'] });
  });

  it('a step added in the diagram appears in the YAML in plain English, for the Author to write', () => {
    let added = '';
    const out = edit(SOURCE, (draft) => {
      const r = addStep(draft, 'steps', 'Check the agent portal shows Completed', 'web', 'receipt');
      added = r.id;
      return r.draft;
    });
    assert.equal(added, 'check_the_agent_portal_shows');
    assert.deepEqual(ids(out).steps, ['dial', 'receipt', added, 'balance']);
    assert.deepEqual((parse(out) as { steps: unknown[] }).steps[2], { id: added, channel: 'web', intent: 'Check the agent portal shows Completed' });
    const first = edit('flow: x\nid: x\nsteps:\n  - id: a\n    channel: api\n    intent: A\n', (draft) => addStep(draft, 'teardown', 'Clean up').draft);
    assert.deepEqual(ids(first), { setup: [], steps: ['a'], teardown: ['clean_up'] });
  });

  it('a step changed or removed in the diagram changes the YAML; the diagram read back matches', () => {
    const out = edit(SOURCE, (draft) => ({
      ...draft,
      steps: draft.steps
        .filter((s) => s.id !== 'receipt')
        .map((s) => (s.id === 'reverse' ? { ...s, sentence: 'Reverse the withdrawal and check the refund SMS', channel: 'api' } : s)),
    }));
    assert.deepEqual(ids(out).steps, ['dial', 'balance']);
    const back = readDiagram(out);
    assert.equal(back.steps.find((s) => s.id === 'reverse')?.title, 'Reverse the withdrawal and check the refund SMS');
    assert.equal(edit('flow: [', (d) => d), 'flow: [', 'unreadable text is left alone');
  });
});

describe('visual builder: between the diagram and the text', () => {
  it('finds each step in the text and the step under the cursor', () => {
    const d = readDiagram(SOURCE);
    const ranges = stepRanges(SOURCE, d.steps);
    assert.deepEqual(
      ranges.map((r) => [r.node, r.line]),
      [
        ['before', 5],
        ['dial', 13],
        ['receipt', 18],
        ['balance', 21],
        ['reverse', 27],
      ],
    );
    assert.equal(stepAtOffset(ranges, SOURCE.indexOf('Wait for the SMS')), 'receipt');
    assert.equal(stepAtOffset(ranges, SOURCE.indexOf('- id: dial')), 'dial', 'the dash line belongs to the step');
    assert.equal(stepAtOffset(ranges, 3), null);
  });

  it('gives steps that share an id their own place in the diagram', () => {
    const d = readDiagram('flow: x\nid: x\nsteps:\n  - id: a\n    channel: api\n    intent: A\n  - id: a\n    channel: api\n    intent: B\n');
    assert.deepEqual(d.steps.map((s) => s.node), ['steps#0', 'steps#1']);
    assert.ok(d.issues.some((i) => i.level === 'error' && i.step === 1));
  });
});
