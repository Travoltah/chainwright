/**
 * Jira defects (build plan slice 5.5, ADR 0033), against a stand-in Jira and a real Postgres: linking checks the
 * account, project and issue type; a failed run files one issue per failing test through the outbox; the same test
 * failing again is a comment; the run lists its issues. Issues carry the run's triage (build plan 12.5c).
 * Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { adfText, startFakeJira, type FakeJira } from '@chainwright/jira/testing';
import type { ErrorBody } from '../errors.js';
import type { RunDetail } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { JiraView } from './jira.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const flow = (id: string, name: string, url: string, status: number) =>
  `flow: ${name}\nid: jira.${id}\nsteps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "${url}/${id}" }\n    assert: { status: ${status} }\n`;

describe('Jira defects (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let jira: FakeJira;
  let target: Server;
  let root = '';
  let url = '';

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;
  const run = async (paths: string[]): Promise<RunDetail> => {
    const res = await call('POST', '/v1/projects/payments/runs', { paths, wait: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (await call('GET', `/v1/runs/${(res.body as { id: string }).id}`)).body as RunDetail;
  };
  /** Waits until the run's defects are all filed (or given up). */
  const defectsOf = async (id: string, count: number): Promise<RunDetail['defects']> => {
    const until = Date.now() + 20_000;
    for (;;) {
      const detail = (await call('GET', `/v1/runs/${id}`)).body as RunDetail;
      if (detail.defects.length >= count && detail.defects.every((d) => d.state !== 'filing')) return detail.defects;
      if (Date.now() > until) assert.fail(`Run ${id} has defects ${JSON.stringify(detail.defects)}; Jira calls: ${jira.calls.slice(-8).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const body = () => ({ site: jira.site, projectKey: 'PAY', email: jira.email });

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/balance' ? 200 : 500).end('{}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    jira = await startFakeJira();
    root = await mkdtemp(join(tmpdir(), 'cw-jira-it-'));
    await mkdir(join(root, 'flows', 'smoke'), { recursive: true });
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), flow('cash-out', 'Agent cash-out', url, 200));
    await writeFile(join(root, 'flows', 'smoke', 'balance.flow.yaml'), flow('balance', 'Balance', url, 200));
    await writeFile(join(root, 'flows', 'smoke', 'broken.flow.yaml'), 'flow: Broken\nsteps: 3\n');
    // A test of a system that is down: a port nothing listens on, opened and closed again.
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const downUrl = `http://127.0.0.1:${(closed.address() as { port: number }).port}`;
    await new Promise((r) => closed.close(r));
    await mkdir(join(root, 'flows', 'other'));
    await writeFile(join(root, 'flows', 'other', 'down.flow.yaml'), flow('down', 'Core is down', downUrl, 200));
    await mkdir(join(root, 'secrets'));
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets'), studioUrl: 'https://studio.example' });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await jira?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('links Jira only when the token, account, project and issue type all work (Admin only)', async () => {
    assert.equal((await call('GET', '/v1/projects/payments/jira')).status, 404);
    const before = await run(['smoke/cash-out.flow.yaml']);
    assert.equal(before.status, 'failed');

    const missing = await call('PUT', '/v1/projects/payments/jira', body());
    assert.equal(missing.status, 409);
    assert.equal(error(missing).code, 'jira_token_missing');
    assert.match(error(missing).message, /The secret "jira_api_token" with the Jira API token is not set/);

    await writeFile(join(root, 'secrets', 'jira_api_token'), 'not-the-token\n');
    assert.equal(error(await call('PUT', '/v1/projects/payments/jira', body())).code, 'jira_auth');
    await writeFile(join(root, 'secrets', 'jira_api_token'), `${jira.token}\n`);
    assert.equal(error(await call('PUT', '/v1/projects/payments/jira', { ...body(), projectKey: 'NOPE' })).code, 'jira_project_not_found');
    const type = await call('PUT', '/v1/projects/payments/jira', { ...body(), issueType: 'Epic' });
    assert.equal(error(type).code, 'jira_issue_type');
    assert.match(error(type).message, /Choose one of: Bug, Task, Story/);
    assert.equal((await call('PUT', '/v1/projects/payments/jira', { ...body(), site: 'http://acme.atlassian.net' })).status, 400);
    const runner = ((await call('POST', '/v1/tokens', { name: 'ci', role: 'runner' })).body as { token: string }).token;
    assert.equal((await call('PUT', '/v1/projects/payments/jira', body(), runner)).status, 403);

    const linked = await call('PUT', '/v1/projects/payments/jira', { ...body(), labels: ['regression'] });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    const view = linked.body as JiraView;
    assert.deepEqual({ ...view, since: 'x' }, { site: jira.site, projectKey: 'PAY', issueType: 'Bug', email: jira.email, tokenSecret: 'jira_api_token', labels: ['regression'], since: 'x' });
    assert.ok(Date.parse(view.since) >= Date.parse(before.finishedAt ?? ''), 'runs before the link are not filed');
    assert.deepEqual((await call('GET', '/v1/projects/payments/jira')).body, view);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(jira.issues().length, 0, 'the run that failed before the link filed nothing');
  });

  it('files one issue per failing test of a failed run, and the run links to them', async () => {
    const failed = await run(['smoke']);
    assert.equal(failed.status, 'failed');
    const defects = await defectsOf(failed.id, 2);
    assert.deepEqual(
      defects.map((d) => [d.test, d.state, d.commented]).sort(),
      [
        ['smoke/broken.flow.yaml', 'filed', false],
        ['smoke/cash-out.flow.yaml', 'filed', false],
      ],
    );
    assert.equal(defects.find((d) => d.test === 'smoke/cash-out.flow.yaml')?.issueKey, 'PAY-1', 'files are filed in run order');
    assert.equal(defects.find((d) => d.issueKey === 'PAY-1')?.url, `${jira.site}/browse/PAY-1`);
    const issues = jira.issues();
    assert.equal(issues.length, 2, 'the passing Balance test files nothing');
    const cashOut = issues.find((i) => i.summary.startsWith('Agent cash-out'))!;
    assert.equal(cashOut.summary, 'Agent cash-out fails at "The service answers"');
    assert.ok(cashOut.labels.includes('regression') && cashOut.labels.includes('chainwright'));
    const text = adfText(cashOut.description);
    assert.match(text, /Cause: .+/);
    assert.match(text, /status: expected 200, got 500/);
    assert.match(text, /Started by: (bootstrap|.+)/);
    assert.match(JSON.stringify(cashOut.description), new RegExp(`https://studio\\.example/projects/payments/runs/${failed.id}`));
    const broken = issues.find((i) => i !== cashOut)!;
    assert.match(adfText(broken.description), /Failing step: The test could not run/);
  });

  it('comments on the open issue when the same test fails again, and passing runs file nothing', async () => {
    const again = await run(['smoke/cash-out.flow.yaml']);
    const [defect] = await defectsOf(again.id, 1);
    assert.deepEqual([defect?.issueKey, defect?.commented, defect?.state], ['PAY-1', true, 'filed']);
    assert.equal(jira.issues().length, 2, 'no new issue');
    assert.equal(jira.issues().find((i) => i.key === 'PAY-1')?.comments.length, 1);

    const passed = await run(['smoke/balance.flow.yaml']);
    assert.equal(passed.status, 'passed');
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(((await call('GET', `/v1/runs/${passed.id}`)).body as RunDetail).defects, []);
    assert.equal(jira.issues().find((i) => i.key === 'PAY-1')?.comments.length, 1, 'each failure is filed once');
  });

  it("waits for the run's triage, and the issue says what the failure most likely is (12.5c)", async () => {
    const down = await run(['other/down.flow.yaml']);
    assert.equal(down.status, 'failed');
    const [defect] = await defectsOf(down.id, 1);
    const issue = jira.issues().find((i) => i.key === defect?.issueKey);
    const text = adfText(issue?.description);
    assert.match(text, /Triage: Environment problem \(90% sure, by a rule\): Step call could not reach the system under test: the connection failed before the product could answer\./);
    assert.match(text, /Next step: Check that the system under test is up and reachable from where the tests run, then run them again\./);
    // The defect was queued only after triage: the run has both.
    const detail = (await call('GET', `/v1/runs/${down.id}`)).body as RunDetail;
    assert.deepEqual(detail.triage?.map((t) => [t.test, t.category]), [['other/down.flow.yaml', 'environment']]);
  });

  it('keeps trying while Jira is down, and says why on the run', async () => {
    jira.resolve('PAY-1');
    jira.failCreates(503, 100);
    const down = await run(['smoke/cash-out.flow.yaml']);
    const until = Date.now() + 10_000;
    let defects: RunDetail['defects'] = [];
    while (Date.now() < until) {
      defects = ((await call('GET', `/v1/runs/${down.id}`)).body as RunDetail).defects;
      if (defects[0]?.error) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(defects[0]?.state, 'filing');
    assert.match(defects[0]?.error ?? '', /Jira answered HTTP 503/);
  });

  it('unlinks (Admin), and later failures file nothing', async () => {
    jira.failCreates(503, 0);
    assert.equal((await call('DELETE', '/v1/projects/payments/jira')).status, 204);
    assert.equal((await call('DELETE', '/v1/projects/payments/jira')).status, 404);
    const count = jira.issues().length;
    const after = await run(['smoke/cash-out.flow.yaml']);
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(((await call('GET', `/v1/runs/${after.id}`)).body as RunDetail).defects, []);
    assert.equal(jira.issues().length, count);
  });
});
