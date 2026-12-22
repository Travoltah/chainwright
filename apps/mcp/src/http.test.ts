/** The MCP server over Streamable HTTP: each caller's own token, origin checks, and both protocol eras. */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHttpServer, type McpHttpServer } from './http.js';
import { readHttpSettings, SettingsError } from './settings.js';

const RUN_ID = '0b9f6f0e-6f5c-4b8e-9d55-3f1f2a8c1d01';

describe('MCP server over Streamable HTTP', () => {
  let api: Server;
  let mcp: McpHttpServer;
  let endpoint: string;
  const tokensSeen: string[] = [];
  let reads = 0;

  before(async () => {
    api = createServer((req, res) => {
      tokensSeen.push(req.headers.authorization ?? '');
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization === 'Bearer cwt_revoked') {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: { code: 'token_revoked', message: 'This token was revoked.' } }));
      }
      const run = { id: RUN_ID, project: { id: 'p1', slug: 'examples' }, environment: null, status: 'queued', selection: {}, trigger: 'mcp', createdBy: 'token:x', queuedAt: 'x', startedAt: null, finishedAt: null, message: null, summary: null };
      if (req.url === '/v1/projects') return res.end(JSON.stringify({ projects: [{ id: 'p1', slug: 'examples', name: 'Examples', flowsPath: 'flows', repository: null }] }));
      if (req.method === 'POST' && req.url === '/v1/projects/examples/runs') return res.end(JSON.stringify(run));
      if (req.url === `/v1/runs/${RUN_ID}`) {
        reads += 1;
        const done = reads % 3 === 0;
        return res.end(JSON.stringify({ ...run, status: done ? 'passed' : 'running', finishedAt: done ? 'y' : null, steps: [], recordings: [], defects: [] }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok));
    mcp = createMcpHttpServer({ apiUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, allowedOrigins: ['https://allowed.example'] }, { pollMs: 20 });
    await new Promise<void>((ok) => mcp.server.listen(0, '127.0.0.1', ok));
    endpoint = `http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`;
  });

  after(async () => {
    await mcp?.close();
    await new Promise((ok) => api.close(ok));
  });

  async function connect(token: string, mode: 'legacy' | 'auto'): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
    await client.connect(transport);
    return client;
  }

  for (const mode of ['legacy', 'auto'] as const) {
    it(`acts with each caller's own token (${mode === 'legacy' ? '2025 clients' : '2026 clients'})`, async () => {
      const amina = await connect('cwt_amina', mode);
      const brian = await connect('cwt_brian', mode);
      tokensSeen.length = 0;
      const a = await amina.callTool({ name: 'list_projects', arguments: {} });
      const b = await brian.callTool({ name: 'list_projects', arguments: {} });
      assert.equal(a.isError, undefined);
      assert.deepEqual((b.structuredContent as { projects: { slug: string }[] }).projects.map((p) => p.slug), ['examples']);
      assert.deepEqual(tokensSeen, ['Bearer cwt_amina', 'Bearer cwt_brian']);
      await amina.close();
      await brian.close();
    });

    it(`sends start_run progress while it waits (${mode})`, async () => {
      const client = await connect('cwt_amina', mode);
      reads = 0;
      const progress: number[] = [];
      const r = await client.callTool({ name: 'start_run', arguments: { project: 'examples' } }, { onprogress: (p) => progress.push(p.progress) });
      assert.equal((r.structuredContent as { status: string }).status, 'passed');
      assert.deepEqual(progress, [1, 2]);
      await client.close();
    });
  }

  it("passes on the API's refusal of a token, naming the header", async () => {
    const client = await connect('cwt_revoked', 'auto');
    const r = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(r.isError, true);
    assert.match((r.content as { text: string }[])[0]?.text ?? '', /This token was revoked\. .*\(the Authorization: Bearer header\)/);
    await client.close();
  });

  it('refuses requests without a token, saying how to send one', async () => {
    const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer/);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /Authorization: Bearer <token>/);
    await assert.rejects(connect('', 'legacy'));
  });

  it('refuses web pages from origins not allowed, and serves allowed ones', async () => {
    const init = (origin: string): RequestInit => ({
      method: 'POST',
      headers: { authorization: 'Bearer cwt_x', origin, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    const evil = await fetch(endpoint, init('http://evil.example'));
    assert.equal(evil.status, 403);
    assert.match(((await evil.json()) as { error: { message: string } }).error.message, /CW_MCP_ALLOWED_ORIGINS/);
    const ok = await fetch(endpoint, init('https://allowed.example'));
    assert.equal(ok.status, 200);
    await ok.body?.cancel();
  });

  it('answers health checks, and 404 off the MCP path', async () => {
    const base = endpoint.replace(/\/mcp$/, '');
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const other = await fetch(`${base}/other`, { headers: { authorization: 'Bearer cwt_x' } });
    assert.equal(other.status, 404);
    assert.match(((await other.json()) as { error: { message: string } }).error.message, /endpoint is \/mcp/);
  });
});

describe('MCP HTTP settings', () => {
  it('reads the address, port and allowed origins, with defaults', () => {
    assert.deepEqual(readHttpSettings({}), { apiUrl: 'http://127.0.0.1:3000', host: '127.0.0.1', port: 8073, allowedOrigins: [] });
    assert.deepEqual(
      readHttpSettings({ CW_API_URL: 'http://api:3000/', CW_MCP_HOST: '0.0.0.0', CW_MCP_PORT: '9000', CW_MCP_ALLOWED_ORIGINS: 'https://claude.ai, http://localhost:3001/' }),
      { apiUrl: 'http://api:3000', host: '0.0.0.0', port: 9000, allowedOrigins: ['https://claude.ai', 'http://localhost:3001'] },
    );
  });

  it('explains bad values', () => {
    assert.throws(() => readHttpSettings({ CW_MCP_PORT: 'eighty' }), (e: Error) => e instanceof SettingsError && /CW_MCP_PORT must be a port/.test(e.message));
    assert.throws(() => readHttpSettings({ CW_MCP_ALLOWED_ORIGINS: 'https://claude.ai/chat' }), /origins only/);
    assert.throws(() => readHttpSettings({ CW_MCP_ALLOWED_ORIGINS: 'claude' }), /not an origin/);
  });
});
