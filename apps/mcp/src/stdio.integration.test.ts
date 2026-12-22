/**
 * The MCP server as an assistant runs it: `cw-mcp` started over stdio by a real MCP client, against a real API and
 * Postgres (skipped unless CW_TEST_PG_HOST is set). Build plan 10.2's and 10.3's "done when".
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { pgSkip, startTestApi, type TestApi } from '@chainwright/api/dist/test-support.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
// Tests run from the repository root.
const repo = process.cwd();
const bin = resolve(repo, 'apps/mcp/dist/bin.js');

/** Starts cw-mcp with this token and connects a client to it, as Claude Code or Claude Desktop would. */
async function connect(base: string, token: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin],
    env: { CW_API_URL: base, CW_TOKEN: token, PATH: process.env['PATH'] ?? '', SystemRoot: process.env['SystemRoot'] ?? '' },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'chainwright-tests', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(transport);
  return client;
}

describe('cw-mcp over stdio (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let viewer: string;
  let client: Client;

  before(async () => {
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: repo });
    const project = await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'examples', name: 'Examples', flowsPath: 'examples/flows' } });
    assert.equal(project.status, 201);
    const token = await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'assistant', role: 'viewer', project: 'examples' } });
    viewer = (token.body as { token: string }).token;
    client = await connect(api.base, viewer);
  });

  after(async () => {
    await client?.close();
    await api?.close();
  });

  it("lists the Examples project's flows, the same as the API", async () => {
    const r = await client.callTool({ name: 'list_flows', arguments: { project: 'examples' } });
    assert.equal(r.isError, undefined);
    const flows = (r.structuredContent as { flows: { file: string; runnable: boolean }[] }).flows;
    const fromApi = (await api.call('GET', '/v1/projects/examples/flows', { token: viewer })).body as { flows: { file: string }[] };
    assert.ok(flows.length >= 5);
    assert.deepEqual(flows.map((f) => f.file), fromApi.flows.map((f) => f.file));
    assert.ok(flows.some((f) => f.file === 'public-api-smoke.flow.yaml' && f.runnable));
  });

  it('sees only what its token allows', async () => {
    const r = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.deepEqual((r.structuredContent as { projects: { slug: string }[] }).projects.map((p) => p.slug), ['examples']);
  });

  it('reads a flow and checks a changed copy of it', async () => {
    const read = await client.callTool({ name: 'read_flow', arguments: { project: 'examples', file: 'public-api-smoke.flow.yaml' } });
    const flow = read.structuredContent as { content: string; outline: unknown[] };
    assert.ok(flow.outline.length > 0);
    const ok = await client.callTool({ name: 'validate_flow', arguments: { project: 'examples', file: 'public-api-smoke.flow.yaml', content: flow.content } });
    assert.equal((ok.structuredContent as { valid: boolean }).valid, true);
    const broken = await client.callTool({
      name: 'validate_flow',
      arguments: { project: 'examples', file: 'public-api-smoke.flow.yaml', content: flow.content.replace(/channel: api/, 'channel: fax') },
    });
    assert.equal((broken.structuredContent as { valid: boolean }).valid, false);
  });

  it('turns an API refusal into a plain tool error', async () => {
    const r = await client.callTool({ name: 'read_flow', arguments: { project: 'examples', file: '../../package.json' } });
    assert.equal(r.isError, true);
  });
});

/** A local stand-in for the public test API that examples/flows/public-api-smoke.flow.yaml calls. */
async function startPublicApi(): Promise<{ baseUrl: string; server: Server }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const json = (status: number, value: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.method === 'POST' && path === '/posts/add') return json(201, { id: 252, ...(JSON.parse(body || '{}') as object) });
      if (path === '/users/1') return json(200, { id: 1, email: 'emily.johnson@x.dummyjson.com' });
      if (path === '/posts/user/1') return json(200, { posts: [{ userId: 1, id: 15 }], total: 1 });
      json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe('cw-mcp runs tests over stdio (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let publicApi: { baseUrl: string; server: Server };
  let runner: Client;
  let viewer: Client;

  before(async () => {
    publicApi = await startPublicApi();
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: repo });
    const ok = async (method: string, path: string, body: unknown): Promise<unknown> => {
      const res = await api.call(method, path, { token: OWNER, body });
      assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body;
    };
    await ok('POST', '/v1/projects', { slug: 'examples', name: 'Examples', flowsPath: 'examples/flows' });
    await ok('PUT', '/v1/projects/examples/environments/public', { env: { baseUrl: publicApi.baseUrl } });
    const token = async (role: string): Promise<string> => ((await ok('POST', '/v1/tokens', { name: `assistant-${role}`, role, project: 'examples' })) as { token: string }).token;
    runner = await connect(api.base, await token('runner'));
    viewer = await connect(api.base, await token('viewer'));
  });

  after(async () => {
    await runner?.close();
    await viewer?.close();
    await api?.close();
    await new Promise((r) => publicApi?.server.close(r));
  });

  it('starts public-api-smoke, reads its passed result, and the run records trigger mcp', async () => {
    const r = await runner.callTool({
      name: 'start_run',
      arguments: { project: 'examples', paths: ['public-api-smoke.flow.yaml'], environment: 'public', steps: 'all' },
    });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    const report = r.structuredContent as { runId: string; status: string; finished: boolean; trigger: string; counts: { total: number; passed: number }; steps: { stepId: string }[] };
    assert.deepEqual([report.status, report.finished, report.trigger], ['passed', true, 'mcp']);
    assert.deepEqual(report.steps.map((s) => s.stepId), ['create_post', 'get_author', 'list_posts']);
    assert.equal(report.counts.passed, report.counts.total);

    const read = await viewer.callTool({ name: 'get_run', arguments: { runId: report.runId } });
    assert.equal((read.structuredContent as { status: string }).status, 'passed');
    const listed = await viewer.callTool({ name: 'list_runs', arguments: { project: 'examples' } });
    assert.deepEqual((listed.structuredContent as { runs: { runId: string; trigger: string }[] }).runs.map((x) => [x.runId, x.trigger]), [[report.runId, 'mcp']]);
    const fromApi = (await api.call('GET', `/v1/runs/${report.runId}`, { token: OWNER })).body as { trigger: string };
    assert.equal(fromApi.trigger, 'mcp');
  });

  it('refuses to start runs with a viewer token, in plain words', async () => {
    const r = await viewer.callTool({ name: 'start_run', arguments: { project: 'examples', paths: ['public-api-smoke.flow.yaml'] } });
    assert.equal(r.isError, true);
    assert.match((r.content as { text: string }[])[0]?.text ?? '', /runner/i);
  });

  it('reads the flow-format reference', async () => {
    const read = await viewer.readResource({ uri: 'chainwright://reference/flow-format' });
    assert.match((read.contents[0] as { text: string }).text, /^# Flow format reference/);
  });
});

describe('cw-mcp without a token', () => {
  it('stops at once and says how to set CW_TOKEN', async () => {
    const run = promisify(execFile);
    await assert.rejects(run(process.execPath, [bin], { env: { PATH: process.env['PATH'] ?? '' } }), (err: { code?: number; stderr?: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr ?? '', /CW_TOKEN is not set/);
      return true;
    });
  });
});
