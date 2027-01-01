import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyEvent, describeHeal, healedLine, targetWords, mergeRun, runTitle, describeParallelFlows, describeSelection, firstToShow, PARALLEL_CHOICES, parseParallelFlows, formatDuration, groupSteps, runStatus, startedBy, rerunBody, startRunBody, stepCounts, viewEvidence, recordingsFor, TRACE_NOTE, USSD_SESSION_TYPE, ACTION_LOG_TYPE, PERF_RESULTS_TYPE, axisTicks, millis, type RunDetail, type RunStep } from './runs.js';

const step = (position: number, over: Partial<RunStep> = {}): RunStep => ({
  position,
  file: 'payments/cash-out.flow.yaml',
  flowId: 'payments.cash-out',
  row: null,
  rowLabel: null,
  phase: 'steps',
  stepId: `s${position}`,
  label: `Step ${position}`,
  channel: 'api',
  status: 'passed',
  attempts: 1,
  startedAt: null,
  durationMs: 100,
  message: null,
  assertions: [],
  extracted: {},
  evidence: [],
  ...over,
});

const run = (over: Partial<RunDetail> = {}): RunDetail => ({
  id: 'r1',
  project: { id: 'p1', slug: 'payments' },
  environment: 'staging',
  status: 'queued',
  selection: {},
  trigger: 'api',
  scheduleId: null,
  createdBy: 'user:dev-runner',
  queuedAt: '2026-12-01T10:00:00Z',
  startedAt: null,
  finishedAt: null,
  message: null,
  summary: null,
  steps: [],
  ...over,
});

describe('live run timeline (done when)', () => {
  it('shows a step running when it starts and replaces it with the result when it ends', () => {
    let r = applyEvent(run(), { type: 'run:started', data: { status: 'running' } });
    assert.equal(r.status, 'running');
    const where = { position: 0, file: 'a.flow.yaml', flowId: 'a', row: null, rowLabel: null, phase: 'steps' as const, stepId: 'login', label: 'Log in', channel: 'web' };
    r = applyEvent(r, { type: 'step:start', data: where });
    assert.deepEqual([r.steps.length, r.steps[0]?.status], [1, 'running']);
    r = applyEvent(r, { type: 'step:start', data: where });
    assert.equal(r.steps.length, 1, 'a repeated event (after reconnecting) changes nothing');
    r = applyEvent(r, { type: 'step:end', data: { ...where, status: 'failed', attempts: 2, durationMs: 1200, message: 'Expected 200, got 500', assertions: [], extracted: {} } });
    assert.deepEqual([r.steps.length, r.steps[0]?.status, r.steps[0]?.message], [1, 'failed', 'Expected 200, got 500']);
    r = applyEvent(r, { type: 'run:finished', data: { status: 'failed', finishedAt: '2026-12-01T10:01:00Z', message: null, summary: { steps: { total: 1, passed: 0, failed: 1, error: 0, skipped: 0, notCompiled: 0 } } } });
    assert.equal(r.status, 'failed');
    assert.equal(applyEvent(r, { type: 'run:started', data: { status: 'running' } }).status, 'failed', 'a late start event never reopens a finished run');
  });

  it('a step result that arrives without its start (runs followed through the database) is added', () => {
    const where = { position: 3, file: 'a.flow.yaml', flowId: 'a', row: 2, rowLabel: 'Alice', phase: 'teardown' as const, stepId: 'cleanup', label: null, channel: 'api' };
    const r = applyEvent(run({ status: 'running' }), { type: 'step:end', data: { ...where, status: 'passed', attempts: 1, durationMs: 5, message: null, assertions: [], extracted: {} } });
    assert.deepEqual(r.steps.map((s) => [s.position, s.status, s.rowLabel]), [[3, 'passed', 'Alice']]);
  });

  it('merges fresh data from the API with newer live updates', () => {
    const live = run({ status: 'failed', finishedAt: 'later', steps: [step(0), step(1, { status: 'failed' }), step(2, { status: 'running' })] });
    const server = run({ status: 'running', steps: [step(0, { evidence: [{ kind: 'response', label: 'r', content: '{}' }] }), step(1, { status: 'failed', evidence: [{ kind: 'log', label: 'l', content: 'x' }] })] });
    const merged = mergeRun(server, live);
    assert.equal(merged.status, 'failed', 'a finished run stays finished');
    assert.deepEqual(merged.steps.map((s) => [s.position, s.status, s.evidence.length]), [
      [0, 'passed', 1],
      [1, 'failed', 1],
      [2, 'running', 0],
    ]);
    assert.equal(mergeRun(run({ status: 'passed' }), run({ status: 'running' })).status, 'passed');
  });

  it('groups steps by flow, then by data row, in the order they ran', () => {
    const groups = groupSteps([step(3, { row: 2, rowLabel: 'Bob' }), step(0, { row: 1, rowLabel: 'Alice' }), step(1, { row: 1, rowLabel: 'Alice' }), step(2, { row: 2, rowLabel: 'Bob' }), step(4, { file: 'b.flow.yaml', flowId: 'b' })]);
    assert.deepEqual(
      groups.map((g) => [g.flowId, g.rows.map((r) => [r.rowLabel, r.steps.map((s) => s.position)])]),
      [
        ['payments.cash-out', [['Alice', [0, 1]], ['Bob', [2, 3]]]],
        ['b', [[null, [4]]]],
      ],
    );
  });

  it('opens on the first failure, else the running step, else the last one', () => {
    assert.equal(firstToShow(run({ steps: [step(0), step(1, { status: 'failed' }), step(2, { status: 'error' })] })), 1);
    assert.equal(firstToShow(run({ steps: [step(0), step(1, { status: 'running' })] })), 1);
    assert.equal(firstToShow(run({ steps: [step(0), step(1)] })), 1);
    assert.equal(firstToShow(run()), null);
    assert.deepEqual(stepCounts(run({ steps: [step(0), step(1, { status: 'failed' }), step(2, { status: 'skipped' }), step(3, { status: 'running' })] })), { total: 4, passed: 1, failed: 1, skipped: 1, running: 1, healed: 0 });
  });
});

describe('evidence (done when)', () => {
  it('shows screenshots from their signed link, and says why one is missing', () => {
    assert.deepEqual(viewEvidence({ kind: 'screenshot', label: 'After login', content: '', artifact: { key: 'r1/0.png', bytes: 10 }, download: { url: 'https://evidence/r1/0.png?sig', expiresAt: '' } }), {
      kind: 'screenshot',
      label: 'After login',
      image: 'https://evidence/r1/0.png?sig',
      link: 'https://evidence/r1/0.png?sig',
    });
    assert.match(viewEvidence({ kind: 'screenshot', label: 's', content: '', omitted: 'Evidence storage is not set up.' }).missing ?? '', /not set up/);
    assert.match(viewEvidence({ kind: 'screenshot', label: 's', content: '', artifact: { key: 'k', bytes: 1 }, download: null }).missing ?? '', /not available/);
  });

  it('plays browser videos and offers traces for download, with how to open them', () => {
    const download = { url: 'https://evidence/r1/v.webm?sig', expiresAt: '' };
    assert.deepEqual(viewEvidence({ kind: 'video', label: 'Browser video', content: '', artifact: { key: 'v', bytes: 9 }, download }), {
      kind: 'video',
      label: 'Browser video',
      video: download.url,
      link: download.url,
    });
    const trace = viewEvidence({ kind: 'trace', label: 'Playwright trace', content: '', artifact: { key: 't', bytes: 9 }, download });
    assert.equal(trace.link, download.url);
    assert.equal(trace.note, TRACE_NOTE);
    assert.match(TRACE_NOTE, /trace\.playwright\.dev/);
    assert.match(viewEvidence({ kind: 'video', label: 'v', content: '', omitted: 'Browser videos and traces are kept only when evidence storage is set up.' }).missing ?? '', /evidence storage/);
    assert.match(viewEvidence({ kind: 'trace', label: 't', content: '', artifact: { key: 't', bytes: 1 }, download: null }).missing ?? '', /cannot make download links/);
  });

  it("finds the recordings of a step's test and data row", () => {
    const video = { kind: 'video' as const, label: 'Browser video', content: '' };
    const run = {
      recordings: [
        { file: 'login.flow.yaml', flowId: 'login', row: 1, rowLabel: 'first', evidence: [video] },
        { file: 'login.flow.yaml', flowId: 'login', row: 2, rowLabel: 'second', evidence: [{ ...video, label: 'Row 2 video' }] },
      ],
    };
    assert.deepEqual(recordingsFor(run, { file: 'login.flow.yaml', flowId: 'login', row: 2 }).map((e) => e.label), ['Row 2 video']);
    assert.deepEqual(recordingsFor(run, { file: 'other.flow.yaml', flowId: 'other', row: null }), []);
    assert.deepEqual(recordingsFor({}, { file: 'login.flow.yaml', flowId: 'login', row: 1 }), []);
  });

  it('pretty-prints JSON in requests and responses, and leaves other text alone', () => {
    assert.equal(viewEvidence({ kind: 'response', label: 'Response', content: 'HTTP 200\n\n{"id":1,"ok":true}' }).text, 'HTTP 200\n\n{\n  "id": 1,\n  "ok": true\n}');
    assert.equal(viewEvidence({ kind: 'transcript', label: 'USSD', content: 'CON Welcome\n1. Withdraw' }).text, 'CON Welcome\n1. Withdraw');
    assert.equal(viewEvidence({ kind: 'response', label: 'r', content: '{not json' }).text, '{not json');
  });
});

describe('run words', () => {
  it('formats durations, statuses and what a run covers', () => {
    assert.deepEqual([formatDuration(350), formatDuration(4200), formatDuration(42_000), formatDuration(125_000), formatDuration(3_780_000)], ['350 ms', '4.2 s', '42 s', '2 min 05 s', '1 h 03 min']);
    assert.deepEqual(runStatus('error'), { label: 'Could not finish', tone: 'bad' });
    assert.equal(describeSelection({ paths: ['a.flow.yaml'] }), 'a.flow.yaml');
    assert.equal(describeSelection({ paths: ['a', 'b', 'c'], tags: ['smoke'], failFast: true }), '3 files, tags smoke');
    assert.equal(describeSelection({}), 'all tests');
    assert.equal(describeSelection({ paths: ['a', 'b'], tags: null, row: null, failFast: null }), '2 files', 'empty values from the API are ignored');
    assert.equal(runTitle(run({ selection: { paths: ['a', 'b'] } })), 'Run of 2 files');
    assert.equal(runTitle(run({ summary: { flows: [{ file: 'a', flowId: 'a', flowName: 'Agent cash-out', status: 'passed', durationMs: 1 }] } })), 'Agent cash-out');
  });

  it('builds the start request, and needs an environment', () => {
    assert.deepEqual(startRunBody({ environment: '' }), { problem: 'Choose the environment to run against.', field: 'environment' });
    assert.deepEqual(startRunBody({ environment: 'staging', paths: ['a.flow.yaml'], failFast: true }).body, { environment: 'staging', paths: ['a.flow.yaml'], failFast: true });
    assert.deepEqual(startRunBody({ environment: 'staging', tags: ['smoke'], paths: [] }).body, { environment: 'staging', tags: ['smoke'] });
  });

  it('sends how many tests run at the same time only when it is more than one, and refuses other values', () => {
    assert.deepEqual(startRunBody({ environment: 'staging', parallelFlows: '4' }).body, { environment: 'staging', parallelFlows: 4 });
    assert.deepEqual(startRunBody({ environment: 'staging', parallelFlows: '1' }).body, { environment: 'staging' });
    assert.deepEqual(startRunBody({ environment: 'staging', parallelFlows: '' }).body, { environment: 'staging' });
    for (const bad of ['0', '17', '2.5', 'four', '-3']) {
      const out = startRunBody({ environment: 'staging', parallelFlows: bad });
      assert.equal(out.body, undefined, bad);
      assert.equal(out.field, 'parallelFlows');
      assert.match(out.problem ?? '', /from 1 to 16/);
    }
    assert.deepEqual([parseParallelFlows(' 16 '), parseParallelFlows(undefined), parseParallelFlows('99')], [16, 1, undefined]);
    assert.deepEqual(PARALLEL_CHOICES, Array.from({ length: 16 }, (_, i) => i + 1));
  });

  it('says how many tests of a run ran at the same time', () => {
    assert.equal(describeParallelFlows({ parallelFlows: 4 }), 'Up to 4 tests at the same time');
    assert.equal(describeParallelFlows({ parallelFlows: 1 }), undefined);
    assert.equal(describeParallelFlows({ parallelFlows: null }), undefined, 'runs from before the setting ran one at a time');
    assert.equal(describeParallelFlows({}), undefined);
    assert.equal(describeSelection({ paths: ['a', 'b'], parallelFlows: 4 }), '2 files', 'the title stays about which tests');
  });
});

describe('who started a run', () => {
  it('names a schedule, a pull request with its author, or the person', () => {
    assert.equal(startedBy({ trigger: 'schedule', createdBy: 'schedule:x' }), 'A schedule');
    const pullRequest = { repository: 'acme/t', number: 7, title: 'Fix', url: 'https://github.com/acme/t/pull/7', commit: 'a'.repeat(40), author: 'amina' };
    assert.equal(startedBy({ trigger: 'pull_request', createdBy: 'github:amina', pullRequest }), 'Pull request #7 by amina');
    assert.equal(startedBy({ trigger: 'pull_request', createdBy: 'github:unknown', pullRequest: { ...pullRequest, author: null } }), 'Pull request #7');
    assert.equal(startedBy({ trigger: 'pull_request', createdBy: 'gitlab:amina', pullRequest: { ...pullRequest, provider: 'gitlab' } }), 'Merge request !7 by amina');
    assert.equal(startedBy({ trigger: 'api', createdBy: 'user:Amina Otieno', pullRequest: null }), 'Amina Otieno');
    assert.equal(startedBy({ trigger: 'mcp', createdBy: 'token:assistant', pullRequest: null }), 'token:assistant through an AI assistant (MCP)');
  });
});

describe('USSD sessions on the run page (build plan 8.4b)', () => {
  it('shows a USSD transcript as a conversation: what was dialled and replied, each screen, and how it ended', () => {
    const content = [
      'Dial *123# from 254700000001 (session cw-1)',
      '  Demo Money',
      '  1. My balance',
      '  2. Withdraw cash',
      '',
      '> 2',
      '  Enter agent number',
      '',
      '> ••••',
      '  Wrong PIN. Try again later.',
      '(session ended)',
    ].join('\n');
    const v = viewEvidence({ kind: 'transcript', label: 'USSD session *123#', content, contentType: USSD_SESSION_TYPE });
    assert.equal(v.text, undefined, 'shown as a conversation, not as text');
    assert.equal(v.conversation?.heading, 'Dial *123# from 254700000001 (session cw-1)');
    assert.deepEqual(v.conversation?.turns, [
      { from: 'phone', text: '*123#' },
      { from: 'app', text: 'Demo Money\n1. My balance\n2. Withdraw cash' },
      { from: 'phone', text: '2' },
      { from: 'app', text: 'Enter agent number' },
      { from: 'phone', text: '••••' },
      { from: 'app', text: 'Wrong PIN. Try again later.' },
      { from: 'note', text: 'The application ended the session.' },
    ]);
    const slow = viewEvidence({ kind: 'transcript', label: 'USSD session *123#', content: 'Dial *123# from 1 (session s)\n> 9\n(no screen)', contentType: USSD_SESSION_TYPE });
    assert.deepEqual(slow.conversation?.turns.at(-1), { from: 'note', text: 'No screen came back in time.' });
    assert.equal(viewEvidence({ kind: 'transcript', label: 'Browser', content: 'goto /' }).text, 'goto /', 'other transcripts stay text');
  });

  it('shows a web or mobile action log as one line per action, marked passed or failed', () => {
    const content = ['✓ 1. launch (2.1 s)', '✓ 2. scroll down to text "Row 15" (2 swipes) (900 ms)', '  note: swiped twice', '✗ 3. tap button "Cash out" (10 s)', ''].join('\n');
    const v = viewEvidence({ kind: 'transcript', label: 'Mobile actions', content, contentType: ACTION_LOG_TYPE });
    assert.equal(v.text, undefined);
    assert.deepEqual(v.actions, [
      { status: 'passed', text: '1. launch (2.1 s)' },
      { status: 'passed', text: '2. scroll down to text "Row 15" (2 swipes) (900 ms)' },
      { status: 'note', text: 'note: swiped twice' },
      { status: 'failed', text: '3. tap button "Cash out" (10 s)' },
    ]);
  });
});

describe('run again with the same values (build plan 11.5b)', () => {
  it('starts the same tests in the same environment with the same seed and options', () => {
    assert.deepEqual(
      rerunBody({
        environment: 'staging',
        selection: { paths: ['cash-out.flow.yaml'], tags: ['smoke'], excludeTags: ['slow'], row: 2, failFast: true, parallelFlows: 4, seed: 'Ab3_x' },
      }),
      { environment: 'staging', paths: ['cash-out.flow.yaml'], tags: ['smoke'], excludeTags: ['slow'], row: 2, failFast: true, parallelFlows: 4, seed: 'Ab3_x' },
    );
  });

  it('leaves out what the run did not set, including the seed of runs from before seeds', () => {
    assert.deepEqual(rerunBody({ environment: null, selection: { paths: [], tags: [], excludeTags: [], row: null, failFast: false, parallelFlows: 1 } }), {});
  });
});

describe('healed steps (build plan 12.3e)', () => {
  const healed = step(1, {
    channel: 'web',
    heal: { action: 2, from: { role: 'button', name: 'Log in' }, candidate: { target: { role: 'button', name: 'Sign in' }, description: 'button "Sign in"', score: 0.84, evidence: [] }, best: [], used: true },
  });

  it('says how a step healed, and nothing for a step that only got a suggestion', () => {
    assert.equal(healedLine(healed), 'Action 3: button "Log in" was missing, so the run used button "Sign in" instead (match 0.84).');
    assert.equal(healedLine({ heal: { ...healed.heal!, carried: true } }), 'Action 3: button "Log in" was missing, so the run used button "Sign in" instead (found earlier in this run).');
    assert.equal(healedLine({ heal: { ...healed.heal!, used: undefined } }), undefined);
    assert.equal(healedLine(step(2)), undefined);
  });

  it('names targets the way step messages do', () => {
    assert.equal(targetWords({ role: 'button', name: 'Sign in' }), 'button "Sign in"');
    assert.equal(targetWords({ label: 'Agent ID' }), 'label "Agent ID"');
    assert.equal(targetWords({ testId: 'go' }), 'test id "go"');
    assert.equal(targetWords('#go'), 'css "#go"');
  });

  it('sends the heal choice, keeps it for a rerun, and counts healed steps', () => {
    assert.deepEqual(startRunBody({ environment: 'staging', heal: 'use' }).body, { environment: 'staging', heal: 'use' });
    assert.deepEqual(startRunBody({ environment: 'staging', heal: '' }).body, { environment: 'staging' }, 'empty: as the environment says');
    assert.deepEqual(startRunBody({ environment: 'staging', heal: 'always' }).body, { environment: 'staging' });
    assert.deepEqual(rerunBody({ environment: 'staging', selection: { heal: 'use' } }), { environment: 'staging', heal: 'use' });
    assert.equal(describeHeal({ heal: 'use' }), 'Missing elements: use the likely element, and mark the step healed');
    assert.equal(describeHeal({ heal: null }), undefined);
    const run = { steps: [healed, step(2)], summary: null } as unknown as RunDetail;
    assert.equal(stepCounts(run).healed, 1);
  });
});

describe('load test results', () => {
  const results = {
    result: {
      requests: 1240,
      failed: 3,
      errorRate: 0.0024,
      throughput: 20.3,
      latency: { avg: 92.4, p50: 85, p90: 140, p95: 180.5, p99: 1240, max: 2310 },
      users: 20,
      durationMs: 61_000,
      thresholds: [
        { name: 'p95', limit: '800ms', actual: 180.5, passed: true },
        { name: 'errors', limit: '0.1%', actual: 0.24, passed: false },
        { name: 'throughput', limit: '10/s', actual: 20.3, passed: true },
      ],
    },
    series: [
      { at: 0, requests: 90, failed: 0, throughput: 18, p50: 80, p95: 150, max: 300 },
      { at: 5, requests: 105, failed: 3, throughput: 21, p50: 88, p95: 190, max: 2310 },
    ],
  };

  it('shows the numbers, the thresholds and the requests over time', () => {
    const v = viewEvidence({ kind: 'response', label: 'Load test results', content: JSON.stringify(results), contentType: PERF_RESULTS_TYPE });
    assert.equal(v.text, undefined);
    assert.equal(v.loadTest?.heading, '1,240 requests from 20 users in 1 min 01 s');
    assert.deepEqual(v.loadTest?.numbers.map((n) => `${n.label}: ${n.value}`), [
      'Requests a second: 20.3',
      'Failed: 3 (0.24%)',
      'Average: 92.4 ms',
      'Half within (p50): 85 ms',
      '95% within (p95): 180.5 ms',
      '99% within (p99): 1.24 s',
      'Slowest: 2.31 s',
    ]);
    assert.deepEqual(v.loadTest?.thresholds, [
      { name: 'p95', limit: '800ms', actual: '180.5 ms', passed: true },
      { name: 'errors', limit: '0.1%', actual: '0.24%', passed: false },
      { name: 'throughput', limit: '10/s', actual: '20.3/s', passed: true },
    ]);
    assert.deepEqual(v.loadTest?.slices[1], { at: 5, requests: 105, failed: 3, throughput: 21, failedPerSecond: 0.6, p50: 88, p95: 190, max: 2310 });
  });

  it('shows results it cannot read as text', () => {
    const v = viewEvidence({ kind: 'response', label: 'Load test results', content: '{"oops"', contentType: PERF_RESULTS_TYPE });
    assert.equal(v.loadTest, undefined);
    assert.equal(v.text, '{"oops"');
  });

  it('writes milliseconds as people read them', () => {
    assert.deepEqual([0.4, 85, 999.9, 1000, 1240, 12_345].map(millis), ['0.4 ms', '85 ms', '999.9 ms', '1 s', '1.24 s', '12.35 s']);
  });

  it('picks round axis ticks from zero to just above the largest value', () => {
    assert.deepEqual(axisTicks(190), [0, 50, 100, 150, 200]);
    assert.deepEqual(axisTicks(21), [0, 10, 20, 30]);
    assert.deepEqual(axisTicks(20), [0, 5, 10, 15, 20]);
    assert.deepEqual(axisTicks(0.6), [0, 0.2, 0.4, 0.6]);
    assert.deepEqual(axisTicks(0), [0, 1]);
  });
});
