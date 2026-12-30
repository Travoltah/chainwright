import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow } from './parse.js';
import { isDataQuery } from './schema.js';

const VALID = `
flow: Agent cash-out, end to end
id: payments.cash-out
tags: [smoke]
context:
  amount: 500
  fee: 10
setup:
  - id: before
    channel: db
    query: SELECT balance FROM wallets WHERE msisdn = :msisdn
    params: { msisdn: "\${data.msisdn}" }
    extract: { balance: "rows[0].balance" }
steps:
  - id: dial
    channel: ussd
    session: "*123#"
    inputs: [2, "\${amount}", "\${secrets.pin}"]
    extract: { txnRef: "regex:Ref (\\\\w+)" }
  - id: verify_api
    channel: api
    request:
      url: "\${env.coreApi}/transactions/\${dial.txnRef}"
    assert:
      status: 200
      body.amount: "\${amount}"
  - id: verify_db
    channel: db
    query: SELECT balance FROM wallets WHERE msisdn = :msisdn
    params: { msisdn: "\${data.msisdn}" }
    assert:
      rows[0].balance: "\${before.balance - amount - fee}"
  - id: portal
    channel: web
    intent: Confirm \${dial.txnRef} shows as Completed in the agent portal
teardown:
  - id: reverse
    channel: api
    request: { method: POST, url: "\${env.coreApi}/reversals", body: { ref: "\${dial.txnRef}" } }
`;

describe('parseFlow', () => {
  it('accepts a valid cross-channel flow', () => {
    const { flow, issues } = parseFlow(VALID);
    assert.deepEqual(issues, []);
    assert.ok(flow);
    assert.equal(flow.steps.length, 4);
    const dial = flow.steps[0];
    assert.equal(dial?.channel, 'ussd');
    if (dial?.channel === 'ussd') assert.deepEqual(dial.inputs, ['2', '${amount}', '${secrets.pin}']);
    const api = flow.steps[1];
    if (api?.channel === 'api') assert.equal(api.request?.method, 'GET');
  });

  it('reports YAML syntax errors with a line number', () => {
    const { flow, issues } = parseFlow('flow: x\nsteps:\n  - id: a\n   channel: api\n');
    assert.equal(flow, undefined);
    assert.equal(issues[0]?.level, 'error');
    assert.match(issues[0]?.message ?? '', /^YAML:/);
    assert.ok(issues[0]?.line);
  });

  it('explains how to fix unquoted brackets inside inline maps', () => {
    const src = 'flow: X\nid: x\nsteps:\n  - id: a\n    channel: api\n    request: { url: "https://x.test" }\n    assert: { rows[0].n: 1, status: 200 }\n';
    const { issues } = parseFlow(src);
    assert.equal(issues[0]?.line, 7);
    assert.match(issues[0]?.message ?? '', /quote keys and values that contain \[ \]/);
  });

  it('rejects an unknown channel and points at its line', () => {
    const src = 'flow: X\nid: x\nsteps:\n  - id: a\n    channel: fax\n    intent: send a fax\n';
    const { issues } = parseFlow(src);
    const err = issues.find((i) => i.path === 'steps[0].channel' || i.path === 'steps[0]');
    assert.ok(err, JSON.stringify(issues));
    assert.match(err.message, /channel must be one of/);
    assert.ok(err.line && err.line >= 4);
  });

  it('rejects unknown keys so typos are caught', () => {
    const src = 'flow: X\nid: x\nsteps:\n  - id: a\n    channel: api\n    intnet: hello\n';
    const { issues } = parseFlow(src);
    assert.ok(issues.some((i) => /intnet/.test(i.message)), JSON.stringify(issues));
  });

  it('takes parallelRows from 1 to 16, and warns when there are no rows', () => {
    const rows = 'data: [ { a: 1 }, { a: 2 } ]\n';
    const step = 'steps:\n  - { id: a, channel: web, intent: one }\n';
    assert.equal(parseFlow(`flow: X\nid: x\n${rows}parallelRows: 4\n${step}`).flow?.parallelRows, 4);
    for (const bad of ['0', '17', '2.5', 'four']) {
      const { flow, issues } = parseFlow(`flow: X\nid: x\n${rows}parallelRows: ${bad}\n${step}`);
      assert.equal(flow, undefined, bad);
      assert.match(issues[0]?.message ?? '', /parallelRows must be a whole number from 1 to 16/, bad);
    }
    const { flow, issues } = parseFlow(`flow: X\nid: x\nparallelRows: 2\n${step}`);
    assert.ok(flow);
    assert.match(issues.find((i) => i.level === 'warning')?.message ?? '', /no effect without data/);
  });

  it('takes a dataset from a database query, read-only, with values from env, secrets and context only', () => {
    const step = 'steps:\n  - id: a\n    channel: web\n    intent: Open \${data.msisdn}\n';
    const ok = parseFlow(
      `flow: X\nid: x\ncontext: { tier: gold }\ndata:\n  connection: reporting\n  query: SELECT msisdn FROM wallets WHERE tier = :tier AND region = :region LIMIT 20\n  params: { tier: "\${tier}", region: "\${env.region}" }\n${step}`,
    );
    assert.ok(ok.flow, JSON.stringify(ok.issues));
    assert.deepEqual(ok.issues, []);
    assert.equal(isDataQuery(ok.flow.data) ? ok.flow.data.connection : '', 'reporting');

    const bad = parseFlow(
      `flow: X\nid: x\ndata:\n  query: DELETE FROM wallets WHERE id = :id AND x = :missing\n  params: { id: "\${data.id}", password: hunter22 }\n${step}`,
    );
    const messages = bad.issues.map((i) => i.message).join('\n');
    assert.equal(bad.flow, undefined);
    assert.match(messages, /A data query reads rows: start it with SELECT/);
    assert.match(messages, /The data query uses :missing but params has no "missing"/);
    assert.match(messages, /runs before any step or row, so \$\{data\.id\} cannot be used there/);
    assert.match(messages, /"password" looks like a secret written in plain text/);
    assert.equal(bad.issues.find((i) => /SELECT/.test(i.message))?.line, 4);

    const typo = parseFlow(`flow: X\nid: x\ndata: { qeury: SELECT 1 }\n${step}`);
    assert.equal(typo.flow, undefined);
  });

  it('requires an intent or channel details', () => {
    const src = 'flow: X\nid: x\nsteps:\n  - id: a\n    channel: db\n';
    const { flow, issues } = parseFlow(src);
    assert.equal(flow, undefined);
    assert.match(issues[0]?.message ?? '', /needs an intent in plain English or a query/);
    assert.equal(issues[0]?.line, 4);
  });

  it('rejects duplicate step ids', () => {
    const src = 'flow: X\nid: x\nsteps:\n  - id: a\n    channel: web\n    intent: one\n  - id: a\n    channel: web\n    intent: two\n';
    const { issues } = parseFlow(src);
    assert.ok(issues.some((i) => /already used at steps\[0\]/.test(i.message)));
  });

  it('rejects references to later steps and unknown names', () => {
    const src = [
      'flow: X',
      'id: x',
      'steps:',
      '  - id: first',
      '    channel: web',
      '    intent: use ${second.ref} and ${nobody.ref}',
      '  - id: second',
      '    channel: web',
      '    intent: make a ref',
    ].join('\n');
    const { issues } = parseFlow(src);
    assert.ok(issues.some((i) => /runs after this step/.test(i.message)), JSON.stringify(issues));
    assert.ok(issues.some((i) => /Unknown name "nobody"/.test(i.message)));
    assert.ok(issues.every((i) => i.line === 6));
  });

  it('warns when a referenced value is not extracted', () => {
    const src = [
      'flow: X',
      'id: x',
      'steps:',
      '  - id: a',
      '    channel: api',
      '    request: { url: "https://example.test" }',
      '    extract: { ref: body.ref }',
      '  - id: b',
      '    channel: web',
      '    intent: open ${a.reference}',
    ].join('\n');
    const { flow, issues } = parseFlow(src);
    assert.ok(flow, 'warnings do not block the flow');
    assert.equal(issues[0]?.level, 'warning');
    assert.match(issues[0]?.message ?? '', /does not extract "reference"/);
  });

  it('reads USSD steps: replies only, a phone number, and a warning for "*" in a reply', () => {
    const src = [
      'flow: X',
      'id: x',
      'steps:',
      '  - id: dial',
      '    channel: ussd',
      '    msisdn: 254700000001',
      '    inputs: ["2", "40*211", "${secrets.pin}", 5]',
    ].join('\n');
    const { flow, issues } = parseFlow(src);
    assert.ok(flow, "a USSD step with replies and no session can run with the environment's serviceCode");
    const step = flow.steps[0];
    assert.equal(step?.channel === 'ussd' ? step.msisdn : undefined, '254700000001');
    assert.deepEqual(step?.channel === 'ussd' ? step.inputs : undefined, ['2', '40*211', '${secrets.pin}', '5']);
    assert.deepEqual(
      issues.map((i) => [i.level, i.path]),
      [['warning', 'steps[0].inputs[1]']],
    );
    assert.match(issues[0]?.message ?? '', /Reply 2 contains "\*"/);
  });

  it('reads load test steps: a profile, thresholds, and a request written out or copied from an API step (ADR 0063)', () => {
    const flow = (perf: string[]): string =>
      ['flow: X', 'id: x', 'steps:', '  - id: balance', '    channel: api', '    request: { url: "${env.api}/balance" }', '  - id: load', '    channel: perf', ...perf.map((l) => `    ${l}`)].join('\n');
    const good = parseFlow(
      flow(['request: { from: balance }', 'profile: { users: 50, rampUp: 30s, duration: 2m, thinkTime: 1s, thresholds: { p95: 800ms, errors: 1%, throughput: 20/s } }', 'expect: { status: [200, 202] }']),
    );
    assert.ok(good.flow, JSON.stringify(good.issues));
    assert.deepEqual(good.issues, []);
    assert.ok(parseFlow(flow(['request: { method: POST, url: "${env.api}/pay", body: { amount: 5 } }', 'profile: { users: 1, duration: 10s }'])).flow);

    const errorsOf = (perf: string[]): string[] => parseFlow(flow(perf)).issues.filter((i) => i.level === 'error').map((i) => i.message);
    assert.match(errorsOf(['request: { from: nowhere }', 'profile: { users: 5, duration: 1m }']).join(), /There is no step "nowhere" to copy the request from/);
    assert.match(errorsOf(['request: { from: load }', 'profile: { users: 5, duration: 1m }']).join(), /"load" is not an API step with a request/);
    assert.match(errorsOf(['request: { from: balance }', 'profile: { users: 5, duration: 1m, thresholds: { errors: 1 } }']).join(), /errors|percentage|string/i);
    assert.match(errorsOf(['request: { from: balance }', 'profile: { users: 5, duration: 1m, thresholds: { throughput: "20 per second" } }']).join(), /requests a second, such as 20\/s/);
    assert.match(errorsOf(['request: { from: balance }', 'profile: { users: 5, duration: 1m, thresholds: { p95: fast } }']).join(), /Use a duration/);
    assert.match(errorsOf(['request: { from: balance }', 'profile: { users: 5, duration: 1m, thresholds: { p75: 1s } }']).join(), /p75|Unrecognized|unknown/i);
    assert.match(errorsOf(['request: { from: balance }']).join(), /needs an intent in plain English or a profile and a request/);
  });

  it('warns about secrets written in plain text', () => {
    const src = [
      'flow: X',
      'id: x',
      'steps:',
      '  - id: login',
      '    channel: api',
      '    request:',
      '      url: https://example.test/login',
      '      headers: { Authorization: "Bearer abc123" }',
      '      body: { username: qa, password: hunter2 }',
    ].join('\n');
    const { issues } = parseFlow(src);
    const warned = issues.filter((i) => i.level === 'warning').map((i) => i.path);
    assert.deepEqual(warned.sort(), ['steps[0].request.body.password', 'steps[0].request.headers.Authorization']);
  });

  it('rejects query parameters that have no value', () => {
    const src = [
      'flow: X',
      'id: x',
      'steps:',
      '  - id: q',
      '    channel: db',
      '    query: SELECT * FROM wallets WHERE msisdn = :msisdn AND kind = :kind',
      '    params: { msisdn: "1" }',
    ].join('\n');
    const { issues } = parseFlow(src);
    assert.equal(issues.length, 1, JSON.stringify(issues));
    assert.equal(issues[0]?.path, 'steps[0].query');
    assert.match(issues[0]?.message ?? '', /uses :kind but params has no "kind"/);
    assert.equal(issues[0]?.line, 6);
  });

  it('rejects a step that uses its own values', () => {
    const src = 'flow: X\nid: x\nsteps:\n  - id: a\n    channel: api\n    request: { url: "${a.url}" }\n';
    const { issues } = parseFlow(src);
    assert.match(issues[0]?.message ?? '', /cannot use its own values/);
  });
});
