/**
 * Build plan slice 3.5, done when: choosing NVIDIA Nemotron 3.5 Super on the dashboard sends the next `cw author` call
 * to it, and the dashboard shows tokens used, tokens remaining and cost for the calls made.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { main, type Io } from '@chainwright/cli';
import { createLlmClient, type LlmClient } from '@chainwright/llm';
import { createBudgets } from './budgets.js';
import { memoryLedger } from './ledger.js';
import { buildRouting } from './models.js';
import type { UsageReport } from './report.js';
import { createGateway } from './server.js';

const TOKEN = 'gateway-test-token-0123456789';
const PROJECT_TOKEN = 'project-token-mobile-0123456789';
const NOW = new Date('2026-11-27T15:00:00Z');
const step = (yaml: string) => JSON.stringify({ status: 'compiled', step_yaml: yaml, questions: [], notes: '', confidence: 0.9 });
const GOOD = step('request: { url: "${env.api}/users/1" }\nassert: { status: 200 }');
const FLOW = (id: string) => ['flow: Dashboard', `id: ${id}`, 'steps:', '  - id: fetch', '    channel: api', '    intent: Read user 1 and check the request succeeded', ''].join('\n');

function fakeIo(cwd: string, env: Record<string, string>): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env, cwd, color: false };
}

describe('dashboard: choose a model, see tokens and cost', () => {
  let dir: string;
  let nvidia: Server;
  let gateway: Server;
  let url: string;
  const nvidiaSeen: { auth?: string; body: { model: string; response_format?: unknown } }[] = [];
  let claudeCalls = 0;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-dashboard-'));
    // Stands in for integrate.api.nvidia.com: an OpenAI-compatible server that answers like Nemotron.
    nvidia = createServer(async (req, res) => {
      let text = '';
      for await (const c of req) text += String(c);
      nvidiaSeen.push({ ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: JSON.parse(text) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', choices: [{ finish_reason: 'stop', message: { content: GOOD } }], usage: { prompt_tokens: 900, completion_tokens: 100 } }));
    });
    await new Promise<void>((ok) => nvidia.listen(0, '127.0.0.1', ok));
    const nvidiaUrl = `http://127.0.0.1:${(nvidia.address() as AddressInfo).port}/v1`;

    const env = { NVIDIA_API_KEY: 'nvapi-test-key' };
    const scriptedClaude = (model: string): LlmClient => ({
      provider: 'claude',
      label: 'Claude',
      model,
      complete: async () => {
        claudeCalls += 1;
        return { text: GOOD, stop: 'end', provider: 'claude', model, usage: { inputTokens: 1000, outputTokens: 500 } };
      },
    });
    const routing = buildRouting({}, env, {
      // The built-in NVIDIA entry, pointed at the stand-in server.
      models: {
        'nvidia-nemotron-3.5-super': {
          provider: 'openai-compatible',
          baseUrl: nvidiaUrl,
          model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          apiKeyEnv: 'NVIDIA_API_KEY',
          label: 'Nemotron 3.5 Super on NVIDIA',
          price: { input: 0, output: 0 },
        },
      },
      make: (settings, e) => (settings.provider === 'claude' ? scriptedClaude(settings.model ?? 'claude-opus-5-5') : createLlmClient(settings, e)),
    });
    gateway = createGateway({
      token: TOKEN,
      routing,
      projectTokens: new Map([[PROJECT_TOKEN, 'mobile']]),
      budgets: createBudgets({ projects: { payments: { tokens: 100_000, per: 'month' } } }),
      ledger: memoryLedger(),
      log: () => {},
      now: () => NOW,
    });
    await new Promise<void>((ok) => gateway.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    await writeFile(join(dir, 'env.yaml'), 'env:\n  api: http://127.0.0.1:1\n');
  });
  after(async () => {
    await new Promise<void>((ok) => gateway.close(() => ok()));
    await new Promise<void>((ok) => nvidia.close(() => ok()));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const admin = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
    fetch(`${url}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const author = async (file: string) => {
    await writeFile(join(dir, file), FLOW(file.replace('.flow.yaml', '')));
    const io = fakeIo(dir, { CW_GATEWAY_TOKEN: TOKEN });
    const code = await main(['author', file, '--env-file', 'env.yaml', '--gateway', url, '--project', 'payments', '--write'], io);
    assert.equal(code, 0, [...io.lines, ...io.errors].join('\n'));
    return readFile(join(dir, file), 'utf8');
  };

  it('serves the dashboard page with a strict content policy', async () => {
    const res = await fetch(`${url}/dashboard`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    const csp = res.headers.get('content-security-policy') ?? '';
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    assert.ok(nonce, csp);
    assert.match(csp, /default-src 'none'/);
    const html = await res.text();
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    assert.ok(!/style="/.test(html), 'no inline style attributes (the policy would block them)');
    for (const text of ['AI model', 'Tokens remaining', 'Cost', 'By project', 'By model', 'Only models whose key is set', 'Good to know', 'optgroup']) assert.ok(html.includes(text), text);
    assert.ok(!html.includes(TOKEN));
    const root = await fetch(`${url}/`, { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/dashboard');
  });

  it('keeps the dashboard API to the shared token', async () => {
    assert.equal((await admin('GET', '/v1/admin/models', undefined, null)).status, 401);
    const res = await admin('GET', '/v1/admin/models', undefined, PROJECT_TOKEN);
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /A project token \(mobile\) cannot open the dashboard/);
  });

  it('switches the Author to NVIDIA Nemotron 3.5 Super and shows tokens, remaining budget and cost (done when)', async () => {
    const models = (await (await admin('GET', '/v1/admin/models')).json()) as { models: { name: string; available: boolean; price?: unknown }[]; routes: Record<string, string | null> };
    assert.deepEqual(models.routes, { default: 'claude-opus-5-5', author: null, heal: null, triage: null });
    assert.deepEqual(models.models.find((m) => m.name === 'nvidia-nemotron-3.5-super')?.available, true);
    assert.equal(models.models.find((m) => m.name === 'gemini-3.8-flash')?.available, false, 'no Gemini key in this test');
    assert.deepEqual([...new Set(models.models.map((m) => (m as { group?: string }).group))], ['Anthropic', 'NVIDIA', 'Google Gemini', 'Groq', 'OpenRouter', 'xAI']);

    // Before: the Author is answered by Claude Opus 5.5.
    assert.match(await author('before.flow.yaml'), /Chainwright Author \(claude-opus-5-5\)/);
    assert.equal(claudeCalls, 1);

    const bad = await admin('PUT', '/v1/admin/routes/author', { model: 'gpt-9' });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: { message: string } }).error.message, /no model named "gpt-9"/);
    const chosen = await admin('PUT', '/v1/admin/routes/author', { model: 'nvidia-nemotron-3.5-super' });
    assert.equal(chosen.status, 200);
    assert.equal(((await chosen.json()) as { routes: Record<string, string> }).routes.author, 'nvidia-nemotron-3.5-super');

    // After: the next call goes to NVIDIA with the NVIDIA key, asking for JSON that matches the step schema.
    assert.match(await author('after.flow.yaml'), /Chainwright Author \(nvidia\/nemotron-3\.5-super-vl-120b-a12b\)/);
    assert.equal(claudeCalls, 1);
    assert.equal(nvidiaSeen.length, 1);
    assert.equal(nvidiaSeen[0]?.auth, 'Bearer nvapi-test-key');
    assert.equal(nvidiaSeen[0]?.body.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
    assert.equal((nvidiaSeen[0]?.body.response_format as { type?: string } | undefined)?.type, 'json_schema');

    const usage = (await (await admin('GET', '/v1/admin/usage?view=month')).json()) as UsageReport;
    assert.equal(usage.totals.tokens, 1500 + 1000);
    assert.equal(usage.totals.calls, 2);
    assert.equal(usage.totals.cost, (1000 * 4 + 500 * 20) / 1_000_000, 'Claude priced at $4 / $20 per million; NVIDIA free');
    assert.equal(usage.totals.remaining, 100_000 - 2500);
    assert.deepEqual(
      usage.models.map((m) => [m.model, m.tokens, m.cost]),
      [
        ['claude-opus-5-5', 1500, 0.014],
        ['nvidia-nemotron-3.5-super', 1000, 0],
      ],
    );
    const payments = usage.projects.find((p) => p.project === 'payments');
    assert.equal(payments?.budget?.used, 2500);
    assert.equal(payments?.budget?.remaining, 97_500);

    assert.equal((await admin('GET', '/v1/admin/usage?view=year')).status, 400);
    assert.equal((await admin('PUT', '/v1/admin/routes/author', { model: null })).status, 200, 'back to the default');
  });
});
