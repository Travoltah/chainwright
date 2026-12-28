import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { checkHealth, ConnectorRegistry, MemoryOutboxStore, Outbox } from '@chainwright/connector-sdk';
import { isJiraSite, JiraClient, JiraError, jiraHttpHosts } from './client.js';
import { defectFingerprint, issueDescription, issueSummary, jiraConnector, marker, triageLine, type DefectPayload, type DefectReport } from './connector.js';
import { adfText, startFakeJira, type FakeJira } from './testing.js';

const report = (over: Partial<DefectReport> = {}): DefectReport => ({
  runId: '11111111-1111-4111-8111-111111111111',
  project: 'payments',
  test: 'smoke/cash-out.flow.yaml',
  flowName: 'Agent cash-out',
  environment: 'staging',
  startedBy: 'Pull request #3 by amina',
  step: 'The withdrawal is accepted',
  row: null,
  cause: 'The response status was 500, not 200.',
  checks: [{ what: 'status', expected: '200', actual: '500' }],
  runUrl: 'https://studio.example/projects/payments/runs/11111111-1111-4111-8111-111111111111',
  reportUrl: 'https://api.example/v1/runs/11111111-1111-4111-8111-111111111111/junit',
  finishedAt: '2026-12-07T09:00:00.000Z',
  ...over,
});

describe('Jira defects against a stand-in Jira', () => {
  let jira: FakeJira;
  let outbox: Outbox;
  const secrets: Record<string, string> = {};
  const target = () => ({ site: jira.site, projectKey: 'PAY', issueType: 'Bug', email: jira.email, tokenSecret: 'jira_api_token', labels: ['regression'] });
  const payload = (over: Partial<DefectReport> = {}, fingerprint = defectFingerprint('p1', 'smoke/cash-out.flow.yaml')): Record<string, unknown> =>
    ({ target: target(), fingerprint, report: report(over) }) satisfies DefectPayload as unknown as Record<string, unknown>;
  const enqueue = (key: string, p = payload()) => outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: key, payload: p });

  before(async () => {
    jira = await startFakeJira();
    secrets['jira_api_token'] = jira.token;
    outbox = new Outbox({
      store: new MemoryOutboxStore(),
      connectors: new ConnectorRegistry([jiraConnector()]),
      context: () => ({ settings: {}, secret: async (name) => secrets[name], log: () => undefined }),
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
    });
  });
  after(async () => jira?.close());

  it('files a failing test as one issue with the step, the cause, the checks and links to the run', async () => {
    await enqueue('defect:run-1:smoke/cash-out.flow.yaml');
    const [r] = await outbox.deliverDue();
    assert.equal(r?.outcome, 'delivered');
    const entry = await outbox.find('jira', 'defect:run-1:smoke/cash-out.flow.yaml');
    assert.deepEqual(entry?.result, { issueKey: 'PAY-1', url: `${jira.site}/browse/PAY-1`, action: 'created' });
    const [issue] = jira.issues();
    assert.equal(issue?.summary, 'Agent cash-out fails at "The withdrawal is accepted"');
    assert.equal(issue?.issueType, 'Bug');
    assert.deepEqual(issue?.labels, ['chainwright', defectFingerprint('p1', 'smoke/cash-out.flow.yaml'), 'regression']);
    const text = adfText(issue?.description);
    for (const part of ['Failing step: The withdrawal is accepted', 'Cause: The response status was 500, not 200.', 'status: expected 200, got 500', 'Started by: Pull request #3 by amina', 'Open the run in Chainwright', 'JUnit report', marker('defect:run-1:smoke/cash-out.flow.yaml')]) {
      assert.ok(text.includes(part), `${part} in ${text}`);
    }
    assert.match(JSON.stringify(issue?.description), /"href":"https:\/\/studio\.example\/projects\/payments\/runs\//);
  });

  it('comments on the open issue when the same test fails again, and never twice for one failure', async () => {
    await enqueue('defect:run-2:smoke/cash-out.flow.yaml', payload({ runId: 'run-2', cause: 'Timed out.' }));
    await outbox.deliverDue();
    assert.equal(jira.issues().length, 1);
    assert.equal(jira.issues()[0]?.comments.length, 1);
    assert.match(adfText(jira.issues()[0]?.comments[0]), /The test failed again\.[\s\S]*Cause: Timed out\./);
    assert.deepEqual((await outbox.find('jira', 'defect:run-2:smoke/cash-out.flow.yaml'))?.result, { issueKey: 'PAY-1', url: `${jira.site}/browse/PAY-1`, action: 'commented' });

    // The same failure enqueued again is the same entry; delivered again (at least once), it finds its comment.
    assert.equal((await enqueue('defect:run-2:smoke/cash-out.flow.yaml')).created, false);
    const sink = jiraConnector().sinks!['defect']!;
    await sink({ payload: payload({ runId: 'run-2' }), idempotencyKey: 'defect:run-2:smoke/cash-out.flow.yaml', attempt: 2 }, { settings: {}, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal(jira.issues()[0]?.comments.length, 1, 'no second comment');
  });

  it('files a new issue once the old one is done, and a separate one for another test', async () => {
    jira.resolve('PAY-1');
    await enqueue('defect:run-3:smoke/cash-out.flow.yaml');
    await enqueue('defect:run-3:smoke/balance.flow.yaml', payload({ test: 'smoke/balance.flow.yaml', flowName: 'Balance', step: null, checks: [] }, defectFingerprint('p1', 'smoke/balance.flow.yaml')));
    await outbox.deliverDue();
    assert.deepEqual(jira.issues().map((i) => [i.key, i.summary]), [
      ['PAY-1', 'Agent cash-out fails at "The withdrawal is accepted"'],
      ['PAY-2', 'Agent cash-out fails at "The withdrawal is accepted"'],
      ['PAY-3', 'Balance fails'],
    ]);
    assert.match(adfText(jira.issues()[2]?.description), /Failing step: The test could not run/);
  });

  it('retries when Jira is down, and finds the issue it made when the answer was lost', async () => {
    const fp = defectFingerprint('p1', 'smoke/login.flow.yaml');
    jira.failCreates(503);
    await enqueue('defect:run-4:smoke/login.flow.yaml', payload({ test: 'smoke/login.flow.yaml', flowName: 'Login' }, fp));
    const [first] = await outbox.deliverDue();
    assert.equal(first?.outcome, 'pending');
    assert.match(first?.error ?? '', /HTTP 503/);
    jira.loseNextCreateAnswer();
    await outbox.deliverDue();
    assert.equal((await outbox.find('jira', 'defect:run-4:smoke/login.flow.yaml'))?.status, 'pending', 'the lost answer counts as a failure');
    const [third] = await outbox.deliverDue();
    assert.equal(third?.outcome, 'delivered');
    const login = jira.issues().filter((i) => i.labels.includes(fp));
    assert.equal(login.length, 1, 'exactly one issue');
    assert.equal(login[0]?.comments.length, 0, 'and no comment about itself');
  });

  it('gives up at once on a wrong project or issue type, and waits for a missing token', async () => {
    await enqueue('defect:run-5:a', { ...payload(), target: { ...target(), projectKey: 'NOPE' } });
    await enqueue('defect:run-5:b', { ...payload({}, defectFingerprint('p1', 'b')), target: { ...target(), issueType: 'Epic' } });
    await enqueue('defect:run-5:c', { ...payload({}, defectFingerprint('p1', 'c')), target: { ...target(), tokenSecret: 'missing_token' } });
    const reports = await outbox.deliverDue();
    assert.deepEqual(reports.map((r) => r.outcome), ['dead', 'dead', 'pending']);
    assert.match(reports[1]?.error ?? '', /issuetype: Specify a valid issue type/);
    assert.match(reports[2]?.error ?? '', /The Jira API token secret "missing_token" is not set/);
  });

  it('checks the account, the project and its issue types, and explains a wrong token', async () => {
    const client = new JiraClient({ site: jira.site, email: jira.email, token: jira.token });
    assert.deepEqual(await client.myself(), { accountId: 'acc-1', displayName: 'QA Bot' });
    assert.deepEqual(await client.project('PAY'), { key: 'PAY', name: 'Payments', issueTypes: ['Bug', 'Task', 'Story'] });
    await assert.rejects(client.project('NOPE'), (e: unknown) => e instanceof JiraError && e.code === 'jira_project_not_found');
    const wrong = new JiraClient({ site: jira.site, email: jira.email, token: 'old' });
    await assert.rejects(wrong.myself(), (e: unknown) => e instanceof JiraError && e.code === 'jira_auth' && !e.retry);
    const health = await checkHealth(jiraConnector(), { settings: { site: jira.site, email: jira.email, tokenSecret: 'jira_api_token' }, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal(health.message, 'Signed in to Jira as QA Bot.');
  });

  it('sends credentials only to https sites, or http on this machine', () => {
    assert.equal(isJiraSite('https://acme.atlassian.net'), true);
    assert.equal(isJiraSite('http://127.0.0.1:8080'), true);
    for (const bad of ['http://acme.atlassian.net', 'acme.atlassian.net', 'https://user:pw@acme.atlassian.net', 'ftp://x']) assert.equal(isJiraSite(bad), false, bad);
    assert.throws(() => new JiraClient({ site: 'http://acme.atlassian.net', email: 'a', token: 'b' }), /https:\/\//);
    // A local stand-in named in CW_JIRA_HTTP_HOSTS (the demo's Demo Jira) may use plain HTTP; nothing else may.
    assert.deepEqual(jiraHttpHosts(' demo-jira, Other '), ['demo-jira', 'other']);
    assert.deepEqual(jiraHttpHosts(undefined), []);
    assert.equal(isJiraSite('http://demo-jira:8071', ['demo-jira']), true);
    assert.equal(isJiraSite('http://Demo-Jira:8071', ['demo-jira']), true);
    assert.equal(isJiraSite('http://acme.atlassian.net', ['demo-jira']), false);
    assert.equal(issueSummary(report({ step: null })), 'Agent cash-out fails');
    assert.match(defectFingerprint('p', 'x'), /^chainwright-[0-9a-f]{12}$/);
  });
});

describe('triage in Jira issues (12.5c)', () => {
  const triage = { category: 'product_bug' as const, confidence: 0.86, summary: 'The fee was taken twice.', nextStep: 'Report a bug against cash-outs.', source: 'model' };

  it('says what the failure most likely is, how sure, from where, and what to do next', () => {
    assert.equal(triageLine(triage), 'Product bug (86% sure, by the model): The fee was taken twice.');
    assert.equal(triageLine({ ...triage, category: 'test_needs_update', confidence: 0.9, source: 'rule' }), 'Test needs updating (90% sure, by a rule): The fee was taken twice.');
    const text = adfText(issueDescription(report({ triage }), 'defect:r:t'));
    assert.ok(text.includes('Triage: Product bug (86% sure, by the model): The fee was taken twice.'), text);
    assert.ok(text.includes('Next step: Report a bug against cash-outs.'), text);
  });

  it('says nothing about triage when the failure was not classified', () => {
    for (const r of [report(), report({ triage: null })]) assert.ok(!adfText(issueDescription(r, 'defect:r:t')).includes('Triage:'));
  });
});
