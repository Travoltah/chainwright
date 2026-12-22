/** Runs through the API against a real Postgres (skipped unless CW_TEST_PG_HOST is set). */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import type { CreatedToken } from '../auth/tokens.controller.js';
import type { ErrorBody } from '../errors.js';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import { markInterruptedRuns } from './executor.js';
import type { Dashboard } from './dashboard.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SECRET = 'tok-very-secret-value';
const repo = process.cwd();

const USERS: Record<string, { name: string; city: string }> = { '1': { name: 'Leanne', city: 'Gwenborough' }, '2': { name: 'Ervin', city: 'Wisokyburgh' } };

const usersFlow = `flow: User lookup
id: test.users
tags: [users]
data: users.csv
steps:
  - id: get_user
    name: Read the user
    channel: api
    request:
      url: "\${env.baseUrl}/users/\${data.userId}"
    extract: { name: body.name }
    assert:
      status: 200
      body.city: "\${data.city}"
  - id: echo_name
    channel: api
    request:
      url: "\${env.baseUrl}/echo"
      query: { name: "\${get_user.name}" }
    assert:
      status: 200
`;

const tokenFlow = `flow: Token check
id: test.token
tags: [smoke]
steps:
  - id: call
    channel: api
    request:
      url: "\${env.baseUrl}/whoami"
      headers: { X-Token: "\${secrets.api_token}" }
    assert:
      status: 200
      body.token: "\${secrets.api_token}"
`;

interface CliStep {
  id: string;
  phase: string;
  status: string;
  message?: string;
}

function runCli(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [resolve(repo, 'apps/cli/dist/bin.js'), 'run', ...args],
      { cwd, env: { ...process.env, CW_SECRET_API_TOKEN: SECRET } },
      (error, stdout) => done({ code: typeof error?.code === 'number' ? error.code : 0, stdout }),
    );
  });
}

for (const mode of RUN_MODES) describe(`runs (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let baseUrl: string;
  let runner: string;
  let viewer: string;

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const user = /^\/users\/(\d+)$/.exec(url.pathname);
      res.setHeader('content-type', 'application/json');
      if (user) {
        const found = USERS[user[1] ?? ''];
        res.statusCode = found ? 200 : 404;
        res.end(JSON.stringify(found ? { id: Number(user[1]), ...found } : {}));
      } else if (url.pathname === '/echo') res.end(JSON.stringify({ name: url.searchParams.get('name') }));
      else if (url.pathname === '/whoami') res.end(JSON.stringify({ token: req.headers['x-token'] }));
      else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-runs-'));
    const flows = join(root, 'team');
    await mkdir(join(flows, 'broken'), { recursive: true });
    // Row 2 expects the wrong city, so it fails.
    await writeFile(join(flows, 'users.csv'), 'userId,city\n1,Gwenborough\n2,Gotham\n');
    await writeFile(join(flows, 'users.flow.yaml'), usersFlow);
    await writeFile(join(flows, 'token.flow.yaml'), tokenFlow);
    await writeFile(join(flows, 'broken', 'bad.flow.yaml'), 'flow: Bad\nsteps: nope\n');
    await writeFile(join(root, 'env.json'), JSON.stringify({ env: { baseUrl } }));

    api = await startTestApi({
      executor: mode,
      bootstrapToken: OWNER,
      flowsRoot: root,
      secretProvider: {
        resolve: async (names): Promise<Record<string, string>> => (names.includes('api_token') ? { api_token: SECRET } : {}),
        missingHint: () => 'test hint',
      },
    });
    const ok = async (method: string, path: string, body?: unknown): Promise<unknown> => {
      const res = await api.call(method, path, { token: OWNER, body });
      assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body;
    };
    await ok('POST', '/v1/projects', { slug: 'team', name: 'Team', flowsPath: 'team' });
    await ok('PUT', '/v1/projects/team/environments/local', { env: { baseUrl }, secrets: ['api_token'] });
    runner = ((await ok('POST', '/v1/tokens', { name: 'ci', role: 'runner' })) as CreatedToken).token;
    viewer = ((await ok('POST', '/v1/tokens', { name: 'read', role: 'viewer' })) as CreatedToken).token;
  });

  after(async () => {
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  const start = (body: Record<string, unknown>, token = runner) => api.call('POST', '/v1/projects/team/runs', { token, body });
  const detail = async (id: string): Promise<RunDetail> => (await api.call('GET', `/v1/runs/${id}`, { token: viewer })).body as RunDetail;

  it('gives the same result as cw run for a flow with a dataset', async () => {
    const res = await start({ paths: ['users.flow.yaml'], environment: 'local', wait: true });
    assert.equal(res.status, 200);
    const run = res.body as RunView;
    assert.equal(run.status, 'failed');
    assert.equal(run.environment, 'local');

    const cli = await runCli(join(root, 'team'), ['users.flow.yaml', '--env-file', '../env.json', '--json']);
    assert.equal(cli.code, 1, 'cw run exits 1 for a failed run');
    const expected = JSON.parse(cli.stdout) as { status: string; rows: { row: number; label: string; result: { steps: CliStep[] } }[] };
    assert.equal(run.status, expected.status);

    const steps = (await detail(run.id)).steps;
    const pick = (s: { phase: string; status: string; message?: string | null }) => ({ phase: s.phase, status: s.status, message: s.message ?? null });
    assert.deepEqual(
      steps.map((s) => ({ row: s.row, rowLabel: s.rowLabel, id: s.stepId, ...pick(s) })),
      expected.rows.flatMap((r) => r.result.steps.map((s) => ({ row: r.row, rowLabel: r.label, id: s.id, ...pick(s) }))),
    );
    assert.deepEqual(steps.map((s) => s.position), steps.map((_, i) => i));
    assert.equal(steps[0]?.extracted['name'], 'Leanne', 'extracted values are stored');
  });

  it('starts in the background, then stores the summary and every step', async () => {
    const res = await start({ environment: 'local' });
    assert.equal(res.status, 202);
    const queued = res.body as RunView;
    assert.ok(['queued', 'running'].includes(queued.status));
    assert.equal(queued.createdBy.startsWith('token:'), true);

    let run = await detail(queued.id);
    for (let i = 0; i < 100 && ['queued', 'running'].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = await detail(queued.id);
    }
    assert.equal(run.status, 'failed', 'the broken file and the failing row fail the run');
    const summary = run.summary as { flows: { flowId: string }[]; problems: { file: string }[]; steps: { total: number } };
    assert.deepEqual(summary.flows.map((f) => f.flowId).sort(), ['test.token', 'test.users']);
    assert.deepEqual(summary.problems.map((p) => p.file), ['broken/bad.flow.yaml']);
    assert.equal(summary.steps.total, run.steps.length);
    assert.ok(run.startedAt && run.finishedAt);
  });

  it('never stores a secret value', async () => {
    const res = await start({ paths: ['token.flow.yaml'], environment: 'local', wait: true });
    const run = res.body as RunView;
    assert.equal(run.status, 'passed', 'the secret reached the flow');
    const stored = await sql<{ text: string }>`
      select coalesce(string_agg(s::text, ''), '') || (select r::text from runs r where r.id = ${run.id}) as text
      from run_steps s where s.run_id = ${run.id}`.execute(api.db);
    const text = stored.rows[0]?.text ?? '';
    assert.ok(!text.includes(SECRET), 'no secret value in runs or run_steps');
    assert.ok(text.includes('••••'), 'the secret was masked');
  });

  it('selects by tags and by data row, like cw run', async () => {
    const smoke = (await start({ tags: ['smoke'], environment: 'local', wait: true })).body as RunView;
    assert.deepEqual([...new Set((await detail(smoke.id)).steps.map((s) => s.flowId))], ['test.token']);

    const row2 = (await start({ paths: ['users.flow.yaml'], row: 2, environment: 'local', wait: true })).body as RunView;
    const steps = (await detail(row2.id)).steps;
    assert.ok(steps.length > 0 && steps.every((s) => s.row === 2));
    assert.equal(row2.status, 'failed');
    const { seed, ...chosen } = row2.selection;
    assert.deepEqual(chosen, { paths: ['users.flow.yaml'], tags: [], excludeTags: [], row: 2, failFast: false, parallelFlows: 1 });
    assert.match(String(seed), /^[0-9a-f]{16}$/, 'every run gets a new seed for generated values');
  });

  it('records runs the MCP server starts as trigger mcp (ADR 0046)', async () => {
    const send = (client: string): Promise<Response> =>
      fetch(`${api.base}/v1/projects/team/runs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${runner}`, 'content-type': 'application/json', 'x-chainwright-client': client },
        body: JSON.stringify({ paths: ['token.flow.yaml'], environment: 'local', wait: true }),
      });
    const fromMcp = (await (await send('mcp')).json()) as RunView;
    assert.equal(fromMcp.trigger, 'mcp');
    const other = (await (await send('something-else')).json()) as RunView;
    assert.equal(other.trigger, 'api', 'only mcp is recorded; other clients are api');
  });

  it('explains selections that cannot run, before creating a run', async () => {
    const cases: [Record<string, unknown>, number, string][] = [
      // A broken file in the selection still makes a (failing) run, as with cw run, so pick valid files here.
      [{ paths: ['users.flow.yaml', 'token.flow.yaml'], tags: ['nothing-has-this'] }, 400, 'no_flows_match'],
      [{ paths: ['missing.flow.yaml'] }, 400, 'path_not_found'],
      [{ paths: ['../other'] }, 400, 'invalid_request'],
      [{ row: 1 }, 400, 'invalid_request'],
      [{ paths: ['token.flow.yaml'], row: 1 }, 400, 'invalid_request'],
      [{ paths: ['users.flow.yaml'], row: 9 }, 400, 'invalid_request'],
      [{ environment: 'prod' }, 404, 'environment_not_found'],
    ];
    const before = await api.db.selectFrom('runs').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow();
    for (const [body, status, code] of cases) {
      const res = await start(body);
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal((res.body as ErrorBody).error.code, code, JSON.stringify(body));
    }
    const afterCount = await api.db.selectFrom('runs').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow();
    assert.equal(afterCount.n, before.n);
  });

  it('serves the JUnit report of a finished run', async () => {
    const run = (await start({ paths: ['token.flow.yaml'], environment: 'local', wait: true })).body as RunView;
    const res = await api.call('GET', `/v1/runs/${run.id}/junit`, { token: viewer });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/xml/);
    assert.match(res.headers.get('content-disposition') ?? '', /chainwright-run-.*\.xml/);
    assert.match(res.body as string, /<testsuites[\s\S]*Token check/);
    assert.ok(!(res.body as string).includes(SECRET));
  });

  it('pages through runs, newest first', async () => {
    const first = (await api.call('GET', '/v1/projects/team/runs?limit=2', { token: viewer })).body as { runs: RunView[]; next: string };
    assert.equal(first.runs.length, 2);
    assert.ok(first.next);
    const second = (await api.call('GET', `/v1/projects/team/runs?limit=100&before=${first.next}`, { token: viewer })).body as {
      runs: RunView[];
      next: string | null;
    };
    assert.equal(second.next, null);
    const ids = [...first.runs, ...second.runs].map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, 'no run appears twice');
    const times = [...first.runs, ...second.runs].map((r) => r.queuedAt);
    assert.deepEqual(times, [...times].sort().reverse());
  });

  it('shows pass rate by flow and the failing flows with their failed step on the dashboard (4.7)', async () => {
    const res = await api.call('GET', '/v1/projects/team/dashboard?days=1', { token: viewer });
    assert.equal(res.status, 200);
    const d = res.body as Dashboard;
    assert.ok(d.runs.total >= 6 && d.runs.byStatus.passed > 0 && d.runs.byStatus.failed > 0, JSON.stringify(d.runs));
    const token = d.processes.find((p) => p.file === 'token.flow.yaml');
    assert.deepEqual([token?.name, token?.passRate, token?.last.status], ['Token check', 1, 'passed']);
    const users = d.failing.find((p) => p.file === 'users.flow.yaml');
    assert.equal(users?.last.status, 'failed');
    assert.ok((users?.passRate ?? 1) < 1);
    assert.equal(users?.failedStep?.stepId, 'get_user', 'the first step that failed in its latest run');
    assert.match(users?.failedStep?.message ?? '', /city/);
    assert.ok(!d.failing.some((p) => p.file === 'token.flow.yaml'));
    assert.equal((await api.call('GET', '/v1/projects/team/dashboard?days=91', { token: viewer })).status, 400);
  });

  it('checks roles and project scope', async () => {
    assert.equal((await start({ paths: ['token.flow.yaml'] }, viewer)).status, 403);
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'other', name: 'Other', flowsPath: 'team' } });
    const scoped = ((await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'o', role: 'viewer', project: 'other' } })).body as CreatedToken).token;
    const anyRun = (await api.call('GET', '/v1/projects/team/runs?limit=1', { token: viewer })).body as { runs: RunView[] };
    const res = await api.call('GET', `/v1/runs/${anyRun.runs[0]?.id}`, { token: scoped });
    assert.equal(res.status, 404);
    assert.equal((res.body as ErrorBody).error.code, 'run_not_found');
  });

  it('marks unfinished runs as error after a restart, with a plain message', async () => {
    const project = await api.db.selectFrom('projects').select('id').where('slug', '=', 'team').executeTakeFirstOrThrow();
    const stuck = await api.db
      .insertInto('runs')
      .values({ project_id: project.id, status: 'running', selection: JSON.stringify({}), trigger: 'api', created_by: 'test' })
      .returning('id')
      .executeTakeFirstOrThrow();
    assert.equal(await markInterruptedRuns(api.db), 1);
    const run = await detail(stuck.id);
    assert.equal(run.status, 'error');
    assert.match(run.message ?? '', /API restarted/);
    const junit = await api.call('GET', `/v1/runs/${stuck.id}/junit`, { token: viewer });
    assert.equal(junit.status, 409);
    assert.equal((junit.body as ErrorBody).error.code, 'report_not_ready');
  });
});
