/**
 * The MCP server as an assistant runs it: `cw-mcp` started over stdio by a real MCP client, against a real API and
 * Postgres (skipped unless CW_TEST_PG_HOST is set). Build plan 10.2's "done when".
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
