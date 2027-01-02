/**
 * Real responses match the response schemas published in /openapi.json, for every documented route.
 * Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { GITHUB_WEBHOOK, signWebhook } from '@chainwright/connector-sdk';
import { startFakeGitHub, type FakeGitHub } from '@chainwright/github/testing';
import { startFakeJira, type FakeJira } from '@chainwright/jira/testing';
import { startFakeTestRail, type FakeTestRail } from '@chainwright/testrail/testing';
import { startFakeXray, type FakeXray } from '@chainwright/xray/testing';
import { startFakeZephyr, type FakeZephyr } from '@chainwright/zephyr/testing';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import { ROUTES } from './document.js';
import { ErrorResponse } from './schemas.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SECRET = 'webhook-secret-for-tests-only';

describe('OpenAPI response schemas (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let gh: FakeGitHub;
  let jira: FakeJira;
  let testrail: FakeTestRail;
  let zephyr: FakeZephyr;
  let xray: FakeXray;
  const checked = new Set<string>();

  /** Calls the API and checks the answer against the documented schema for that route and status. */
  async function call(method: string, path: string, body?: unknown, token: string | undefined = OWNER): Promise<{ status: number; body: unknown }> {
    const res = await api.call(method, path, token === undefined ? { body } : { token, body });
    const bare = path.split('?')[0] ?? path;
    const route = ROUTES.find(
      (r) => r.method === method.toLowerCase() && new RegExp(`^${r.path.replace(/:[A-Za-z]+/g, '[^/]+').replace('.', '\\.')}$`).test(bare),
    );
    assert.ok(route, `${method} ${bare} is documented`);
    const doc = route.responses[res.status];
    if (doc?.schema) {
      const parsed = doc.schema.safeParse(res.body);
      assert.ok(parsed.success, `${method} ${bare} ${res.status}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3))}`);
    } else if (doc?.contentType) {
      assert.match(res.headers.get('content-type') ?? '', new RegExp(doc.contentType.replace('/', '\\/')));
    } else if (res.status >= 400) {
      assert.ok(ErrorResponse.safeParse(res.body).success, `${method} ${bare} ${res.status} uses the error shape`);
    } else {
      assert.ok(doc, `${method} ${bare} documents status ${res.status}`);
    }
    checked.add(`${route.method} ${route.path}`);
    return { status: res.status, body: res.body };
  }

  before(async () => {
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    root = await mkdtemp(join(tmpdir(), 'cw-api-openapi-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'ping.flow.yaml'), 'flow: Ping\nid: t.ping\ntags: [smoke]\nsteps:\n  - id: ping\n    channel: api\n    request: { url: "${env.baseUrl}/ping" }\n    assert: { status: 200 }\n');
    await writeFile(join(root, 'flows', 'bad.flow.yaml'), 'flow: Bad\nsteps: 3\n');
    // Through Temporal when the tests can use it, so schedule answers are checked too; they are errors without it.
    gh = await startFakeGitHub();
    jira = await startFakeJira();
    await mkdir(join(root, 'secrets'));
    await writeFile(join(root, 'secrets', 'jira_api_token'), jira.token);
    testrail = await startFakeTestRail();
    await writeFile(join(root, 'secrets', 'testrail_api_key'), testrail.key);
    zephyr = await startFakeZephyr();
    await writeFile(join(root, 'secrets', 'zephyr_api_token'), zephyr.token);
    xray = await startFakeXray();
    await writeFile(join(root, 'secrets', 'xray_client_id'), xray.clientId);
    await writeFile(join(root, 'secrets', 'xray_client_secret'), xray.clientSecret);
    gh.addRepo('acme/tests', { installationId: '5' }, { 'flows/ping.flow.yaml': 'flow: Ping\nid: g.ping\nsteps:\n  - id: ping\n    channel: api\n    request: { url: "http://127.0.0.1:1" }\n' });
    api = await startTestApi({
      bootstrapToken: OWNER,
      flowsRoot: root,
      executor: RUN_MODES.includes('temporal') ? 'temporal' : 'in-process',
      github: { appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl },
      githubWebhookSecret: SECRET,
      secretsDir: join(root, 'secrets'),
    });
    process.env['OPENAPI_TEST_BASE_URL'] = baseUrl;
  });

  after(async () => {
    await api?.close();
    await gh?.close();
    await jira?.close();
    await testrail?.close();
    await zephyr?.close();
    await xray?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('matches the documented schema for every route', async () => {
    await call('GET', '/health', undefined, undefined);
    await call('GET', '/openapi.json', undefined, undefined);
    await call('GET', '/v1/me');

    const token = (await call('POST', '/v1/tokens', { name: 'ci', role: 'runner', expiresInDays: 30 })).body as { id: string };
    await call('GET', '/v1/tokens?includeRevoked=true');
    await call('DELETE', `/v1/tokens/${token.id}`);

    await call('POST', '/v1/projects', { slug: 'demo', name: 'Demo', flowsPath: 'flows' });
    await call('POST', '/v1/projects', { slug: 'demo', name: 'Demo', flowsPath: 'flows' }); // 409
    await call('GET', '/v1/projects');
    await call('GET', '/v1/projects/demo');
    await call('PATCH', '/v1/projects/demo', { name: 'Demo project' });

    const baseUrl = process.env['OPENAPI_TEST_BASE_URL'];
    await call('PUT', '/v1/projects/demo/environments/local', { env: { baseUrl }, secrets: ['pin'] });
    await call('PUT', '/v1/projects/demo/people/alice', { role: 'author' });
    await call('PUT', '/v1/projects/demo/people/bad%20name', { role: 'author' }); // 400
    await call('GET', '/v1/projects/demo/people');
    await call('GET', '/v1/me?project=demo');
    await call('DELETE', '/v1/projects/demo/people/alice');
    await api.db.insertInto('groups').values({ display_name: 'Testers' }).execute();
    await call('GET', '/v1/groups');
    await call('PUT', '/v1/projects/demo/groups/testers', { role: 'runner' });
    await call('PUT', '/v1/projects/demo/groups/missing', { role: 'runner' }); // 404
    await call('GET', '/v1/projects/demo/groups');
    await call('DELETE', '/v1/projects/demo/groups/testers');
    await call('GET', '/v1/audit/verify');
    await call('GET', '/v1/audit/verify?checkpoint=latest'); // 400
    await call('GET', '/v1/audit/export?format=jsonl');
    await call('PUT', '/v1/projects/demo/environments/local', { env: { baseUrl } });
    await call('PUT', '/v1/projects/demo/environments/bad', { env: { pin: '1234' } }); // 400 secret_value
    await call('GET', '/v1/projects/demo/environments');
    await call('GET', '/v1/projects/demo/environments/local');
    await call('GET', '/v1/projects/demo/environments/missing'); // 404

    await call('PUT', '/v1/projects/demo/data-sets/agents', { content: 'agent,pin\n40211,secret:agent_07_pin\n', format: 'csv' }); // 201
    await call('PUT', '/v1/projects/demo/data-sets/agents', { rows: [{ agent: '40211', pin: 'secret:agent_07_pin' }] }); // 200
    await call('PUT', '/v1/projects/demo/data-sets/plain', { rows: [{ pin: '1234' }] }); // 400 secret_value
    await call('GET', '/v1/projects/demo/data-sets');
    await call('GET', '/v1/projects/demo/data-sets/agents');
    await call('GET', '/v1/projects/demo/data-sets/agents/leases');
    await call('DELETE', '/v1/projects/demo/data-sets/agents/leases/00000000-0000-4000-8000-000000000000'); // 404
    await call('DELETE', '/v1/projects/demo/data-sets/agents');
    await call('DELETE', '/v1/projects/demo/data-sets/agents'); // 404

    await call('GET', '/v1/projects/demo/flows?tags=smoke');
    assert.equal(((await call('GET', '/v1/projects/demo/flows/source?file=ping.flow.yaml')).body as { outline: unknown[] }).outline.length, 1);
    await call('GET', '/v1/projects/demo/flows/source?file=bad.flow.yaml');
    assert.equal((await call('GET', '/v1/projects/demo/flows/source?file=../flows/missing.flow.yaml')).status, 404);
    const draft = 'flow: Draft\nid: t.draft\nsteps:\n  - id: ping\n    channel: api\n    intent: Check the service answers\n';
    assert.equal(((await call('POST', '/v1/projects/demo/flows/validate', { file: 'drafts/draft.flow.yaml', content: draft })).body as { valid: boolean }).valid, true);
    assert.equal(((await call('POST', '/v1/projects/demo/flows/validate', { file: 'drafts/bad.flow.yaml', content: 'flow: Bad\nsteps: 3\n' })).body as { valid: boolean }).valid, false);
    assert.equal((await call('POST', '/v1/projects/demo/flows/validate', { file: 'notes.txt', content: draft })).status, 400);
    assert.equal((await call('PUT', '/v1/projects/demo/flows/source', { file: 'drafts/draft.flow.yaml', content: draft, hash: null })).status, 201);
    assert.equal((await call('PUT', '/v1/projects/demo/flows/source', { file: 'drafts/draft.flow.yaml', content: draft, hash: null })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/demo/flows/source', { file: 'drafts/bad.flow.yaml', content: 'flow: Bad\nsteps: 3\n', hash: null })).status, 400);
    const templates = (await call('GET', '/v1/projects/demo/templates')).body as { templates: { name: string }[] };
    assert.ok(templates.templates.some((t) => t.name === 'cash-out'));
    assert.equal((await call('POST', '/v1/projects/demo/templates/cash-out/flow', { values: { msisdn: '254700000001', agent: '40211' } })).status, 200);
    assert.equal((await call('POST', '/v1/projects/demo/templates/cash-out/flow', { values: {} })).status, 400);
    assert.equal((await call('POST', '/v1/projects/demo/templates/nope/flow', {})).status, 404);
    // No gateway in this test: the Author is not set up.
    assert.equal((await call('POST', '/v1/projects/demo/flows/author', { file: 'drafts/draft.flow.yaml', content: draft })).status, 503);
    // Exploring runs earlier steps against an environment, so it needs one.
    const noEnv = await call('POST', '/v1/projects/demo/flows/author', { file: 'drafts/draft.flow.yaml', content: draft, explore: true });
    assert.equal(noEnv.status, 400);
    assert.match(JSON.stringify(noEnv.body), /Choose the environment to explore with/);

    const queued = (await call('POST', '/v1/projects/demo/runs', { paths: ['ping.flow.yaml'], environment: 'local' })).body as { id: string };
    const run = (await call('POST', '/v1/projects/demo/runs', { environment: 'local', wait: true })).body as { id: string };
    await call('GET', '/v1/projects/demo/runs?limit=1');
    await call('GET', '/v1/projects/demo/dashboard?days=7');
    await call('GET', '/v1/projects/demo/dashboard?days=0'); // 400
    // No ClickHouse in this test: trends are not set up (trends.integration.test.ts checks the answers with it).
    await call('GET', '/v1/projects/demo/trends?days=7'); // 503
    await call('GET', '/v1/projects/demo/trends/steps?test=ping.flow.yaml'); // 503
    await call('GET', `/v1/runs/${run.id}`);
    await call('GET', `/v1/runs/${run.id}/junit`);
    await call('GET', `/v1/runs/${run.id}/events`);
    await call('GET', `/v1/runs/${queued.id}`);
    await call('POST', `/v1/runs/${run.id}/cancel`); // 409 run_finished

    await call('POST', '/v1/projects/demo/schedules', { name: 'nightly', cron: '0 6 * * *', environment: 'local', tags: ['smoke'] });
    await call('POST', '/v1/projects/demo/schedules', { name: 'nightly', cron: '0 6 * * *' }); // 409
    await call('GET', '/v1/projects/demo/schedules');
    await call('GET', '/v1/projects/demo/schedules/nightly');
    await call('PATCH', '/v1/projects/demo/schedules/nightly', { paused: true });
    await call('POST', '/v1/projects/demo/schedules/nightly/trigger');
    await call('DELETE', '/v1/projects/demo/schedules/nightly');

    // A proposed fix as a run would store it (build plan 12.4).
    const demo = await api.db.selectFrom('projects').select('id').where('slug', '=', 'demo').executeTakeFirstOrThrow();
    const proposal = await api.db
      .insertInto('heal_proposals')
      .values({
        project_id: demo.id,
        flow_file: 'ping.flow.yaml',
        step_id: 'open',
        action_index: 2,
        from_target: JSON.stringify({ role: 'button', name: 'Log in' }),
        to_target: JSON.stringify({ role: 'button', name: 'Sign in' }),
        to_key: JSON.stringify({ role: 'button', name: 'Sign in' }),
        description: 'button "Sign in"',
        score: 0.84,
        evidence: JSON.stringify(['inside the same form "Agent login"']),
        best: JSON.stringify([{ description: 'button "Sign in"', score: 0.84 }]),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    assert.equal(((await call('GET', '/v1/projects/demo/heal-proposals')).body as { proposals: unknown[] }).proposals.length, 1);
    assert.equal((await call('POST', `/v1/projects/demo/heal-proposals/${proposal.id}/reject`)).status, 200);
    // ping.flow.yaml has no such step, so accepting finds the proposal stale (12.4b).
    assert.equal((await call('POST', `/v1/projects/demo/heal-proposals/${proposal.id}/accept`)).status, 409);
    assert.equal((await call('POST', '/v1/projects/demo/heal-proposals/00000000-0000-4000-8000-000000000000/reject')).status, 404);
    assert.equal((await call('GET', '/v1/projects/demo/screenshot-reviews?status=all')).status, 200);
    assert.equal((await call('POST', '/v1/projects/demo/screenshot-reviews/00000000-0000-4000-8000-000000000000/approve')).status, 404);
    assert.equal((await call('GET', '/v1/projects/demo/screenshot-reviews/00000000-0000-4000-8000-000000000000')).status, 404);
    assert.equal((await call('POST', '/v1/projects/demo/screenshot-reviews/00000000-0000-4000-8000-000000000000/dismiss')).status, 404);

    await call('POST', '/v1/projects', { slug: 'linked', name: 'Linked', flowsPath: 'flows' });
    assert.equal((await call('GET', '/v1/projects/linked/repository')).status, 404);
    assert.equal((await call('PUT', '/v1/projects/linked/repository', { owner: 'acme', repo: 'missing' })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/linked/repository', { owner: 'acme', repo: 'tests', path: 'flows' })).status, 200);
    await call('GET', '/v1/projects/linked');
    assert.equal((await call('GET', '/v1/projects/linked/repository')).status, 200);
    assert.equal((await call('POST', '/v1/projects/linked/repository/sync')).status, 200);
    assert.equal((await call('PUT', '/v1/projects/linked/flows/source', { file: 'x.flow.yaml', content: draft, hash: null })).status, 201);
    assert.equal(((await call('GET', '/v1/projects/linked/flows/source?file=x.flow.yaml&version=mine')).body as { pullRequest: { number: number } }).pullRequest.number, 1);
    assert.equal((await call('PUT', '/v1/projects/linked/repository/checks', { paths: ['.'] })).status, 200);
    assert.equal((await call('PUT', '/v1/projects/linked/repository/checks', { paths: ['nothing-here'] })).status, 400);
    assert.equal((await call('DELETE', '/v1/projects/linked/repository/checks')).status, 204);
    // The webhook is signed, not sent with a token, so it is called here and checked against its schema by hand.
    const webhook = ROUTES.find((r) => r.path === '/v1/webhooks/github');
    for (const [body, secret, status] of [[JSON.stringify(gh.pushEvent('acme/tests', 'main')), SECRET, 202], ['{}', 'wrong-secret-for-tests', 401]] as const) {
      const res = await fetch(`${api.base}/v1/webhooks/github`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, secret, body) },
        body,
      });
      assert.equal(res.status, status);
      const parsed = webhook?.responses[status]?.schema?.safeParse(await res.json());
      assert.ok(parsed?.success, `POST /v1/webhooks/github ${status}: ${JSON.stringify(parsed?.error?.issues)}`);
    }
    checked.add('post /v1/webhooks/github');
    // This API has no GitLab settings, so GitLab's webhook answers 409; the GitLab loop is in gitlab.integration.test.ts.
    const gitlab = await fetch(`${api.base}/v1/webhooks/gitlab`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': 'a-token' }, body: '{}' });
    assert.equal(gitlab.status, 409);
    const gitlabParsed = ROUTES.find((r) => r.path === '/v1/webhooks/gitlab')?.responses[409]?.schema?.safeParse(await gitlab.json());
    assert.ok(gitlabParsed?.success, `POST /v1/webhooks/gitlab 409: ${JSON.stringify(gitlabParsed?.error?.issues)}`);
    checked.add('post /v1/webhooks/gitlab');
    // Nor Bitbucket settings; the Bitbucket loop is in bitbucket.integration.test.ts.
    const bitbucket = await fetch(`${api.base}/v1/webhooks/bitbucket`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-event-key': 'repo:push', 'x-hub-signature': 'sha256=00' }, body: '{}' });
    assert.equal(bitbucket.status, 409);
    const bitbucketParsed = ROUTES.find((r) => r.path === '/v1/webhooks/bitbucket')?.responses[409]?.schema?.safeParse(await bitbucket.json());
    assert.ok(bitbucketParsed?.success, `POST /v1/webhooks/bitbucket 409: ${JSON.stringify(bitbucketParsed?.error?.issues)}`);
    checked.add('post /v1/webhooks/bitbucket');
    // Nor Azure DevOps settings; the Azure Repos loop is in azure-repos.integration.test.ts.
    const azure = await fetch(`${api.base}/v1/webhooks/azure-repos`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic eDp5' }, body: '{"eventType":"git.push"}' });
    assert.equal(azure.status, 409);
    const azureParsed = ROUTES.find((r) => r.path === '/v1/webhooks/azure-repos')?.responses[409]?.schema?.safeParse(await azure.json());
    assert.ok(azureParsed?.success, `POST /v1/webhooks/azure-repos 409: ${JSON.stringify(azureParsed?.error?.issues)}`);
    checked.add('post /v1/webhooks/azure-repos');
    assert.equal((await call('DELETE', '/v1/projects/linked/repository')).status, 204);
    assert.equal((await call('POST', '/v1/projects/linked/repository/sync')).status, 404);

    assert.equal((await call('GET', '/v1/projects/demo/jira')).status, 404);
    assert.equal((await call('PUT', '/v1/projects/demo/jira', { site: jira.site, projectKey: 'NOPE', email: jira.email })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/demo/jira', { site: jira.site, projectKey: 'PAY', email: jira.email })).status, 200);
    assert.equal((await call('GET', '/v1/projects/demo/jira')).status, 200);
    assert.equal((await call('DELETE', '/v1/projects/demo/jira')).status, 204);

    assert.equal((await call('GET', '/v1/projects/demo/testrail')).status, 404);
    assert.equal((await call('PUT', '/v1/projects/demo/testrail', { site: testrail.site, email: testrail.email, projectId: 9 })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/demo/testrail', { site: testrail.site, email: testrail.email, projectId: 1, cases: { 'ping.flow.yaml': 'C101' } })).status, 200);
    assert.equal((await call('GET', '/v1/projects/demo/testrail')).status, 200);
    assert.equal((await call('DELETE', '/v1/projects/demo/testrail')).status, 204);

    assert.equal((await call('GET', '/v1/projects/demo/zephyr')).status, 404);
    assert.equal((await call('PUT', '/v1/projects/demo/zephyr', { apiUrl: zephyr.apiUrl, projectKey: 'NOPE' })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/demo/zephyr', { apiUrl: zephyr.apiUrl, projectKey: 'PAY', cases: { 'ping.flow.yaml': 'PAY-T1' } })).status, 200);
    assert.equal((await call('GET', '/v1/projects/demo/zephyr')).status, 200);
    assert.equal((await call('DELETE', '/v1/projects/demo/zephyr')).status, 204);
    assert.equal((await call('GET', '/v1/projects/demo/xray')).status, 404);
    assert.equal((await call('PUT', '/v1/projects/demo/xray', { apiUrl: xray.apiUrl, projectKey: 'NOPE' })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/demo/xray', { apiUrl: xray.apiUrl, projectKey: 'PAY', cases: { 'ping.flow.yaml': 'PAY-1' } })).status, 200);
    assert.equal((await call('GET', '/v1/projects/demo/xray')).status, 200);
    assert.equal((await call('DELETE', '/v1/projects/demo/xray')).status, 204);

    assert.equal((await call('GET', '/v1/projects/demo/notifications')).status, 404);
    const slackSettings = { channels: [{ name: 'alerts', type: 'slack', webhookSecret: 'jira_api_token' }, { name: 'team', type: 'teams', webhookSecret: 'jira_api_token' }], rules: [{ channel: 'alerts', when: 'failure' }] };
    assert.equal((await call('PUT', '/v1/projects/demo/notifications', { ...slackSettings, channels: [{ name: 'alerts', type: 'slack' }] })).status, 409);
    assert.equal((await call('PUT', '/v1/projects/demo/notifications', slackSettings)).status, 200);
    assert.equal((await call('GET', '/v1/projects/demo/notifications')).status, 200);
    assert.equal((await call('POST', '/v1/projects/demo/notifications/test', { channel: 'nope' })).status, 404);
    assert.equal((await call('POST', '/v1/projects/demo/notifications/test', { channel: 'alerts' })).status, 409, 'the secret holds no webhook address');
    assert.equal((await call('DELETE', '/v1/projects/demo/notifications')).status, 204);

    // Recordings need Chromium and a site; recordings.integration.test.ts drives them. Here, the documented errors.
    const nowhere = '/v1/projects/demo/recordings/00000000-0000-4000-8000-000000000000';
    assert.equal((await call('POST', '/v1/projects/demo/recordings', { environment: 'missing' })).status, 404);
    assert.equal((await call('GET', nowhere)).status, 404);
    assert.equal((await call('GET', `${nowhere}/events`)).status, 404);
    assert.equal((await call('POST', `${nowhere}/input`, { type: 'scroll', dy: 100 })).status, 404);
    assert.equal((await call('POST', `${nowhere}/finish`, { file: 'x.flow.yaml' })).status, 404);
    assert.equal((await call('DELETE', nowhere)).status, 404);

    await call('POST', '/v1/projects', { slug: 'gone', name: 'Gone', flowsPath: 'flows' });
    await call('PUT', '/v1/projects/gone/environments/x', {});
    await call('DELETE', '/v1/projects/gone/environments/x');
    await call('DELETE', '/v1/projects/gone');
    await call('GET', '/v1/projects', undefined, 'cwt_unknown'); // 401

    const missing = ROUTES.map((r) => `${r.method} ${r.path}`).filter((r) => !checked.has(r));
    assert.deepEqual(missing, [], 'every documented route was called');
  });
});
