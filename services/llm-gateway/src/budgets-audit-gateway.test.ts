/**
 * Build plan slice 3.4, done when: a project over its budget is refused with a message that says how to raise
 * the limit. Also covers project identity, the audit log (redacted) and the response cache through a real gateway.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { main, type Io } from '@chainwright/cli';
import { GatewayClient, LlmError, type LlmClient, type LlmRequest } from '@chainwright/llm';
import { createAuditLog, type AuditEntry } from './audit.js';
import { createBudgets, fileUsage } from './budgets.js';
import { createCache } from './cache.js';
import { createRedactor, redactionKey } from './redaction/redactor.js';
import { createGateway, type CallLog } from './server.js';

const TOKEN = 'gateway-test-token-0123456789';
const MOBILE_TOKEN = 'mobile-project-token-0123456789';
const NOW = new Date('2026-11-27T15:00:00Z');

const step = (yaml: string) => JSON.stringify({ status: 'compiled', step_yaml: yaml, questions: [], notes: '', confidence: 0.9 });
const FLOW = ['flow: Budgeted', 'id: gw.budget', 'steps:', '  - id: fetch', '    channel: api', '    intent: Read user 1 and check the request succeeded', ''].join('\n');

function fakeIo(cwd: string, env: Record<string, string>): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env, cwd, color: false };
}

describe('budgets, audit and cache through the gateway', () => {
  let dir: string;
  let server: Server;
  let url: string;
  const asked: LlmRequest[] = [];
  const logs: CallLog[] = [];
  // Every answer costs 60 tokens (40 in, 20 out).
  const provider: LlmClient = {
    provider: 'scripted',
    label: 'Scripted',
    model: 'scripted-1',
    complete: async (r) => {
      asked.push(r);
      return { text: step('request: { url: "${env.api}/users/1" }\nassert: { status: 200 }'), stop: 'end', provider: 'scripted', model: 'scripted-1', usage: { inputTokens: 40, outputTokens: 20 } };
    },
  };
  const ask = (content: string): LlmRequest => ({ task: 'author', system: 'You write steps.', messages: [{ role: 'user', content }] });
  const auditLines = async (): Promise<AuditEntry[]> =>
    (await readFile(join(dir, 'audit', '2026-11-27.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as AuditEntry);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-gateway-budget-'));
    server = createGateway({
      token: TOKEN,
      routing: { clientFor: () => provider, describe: () => [] },
      projectTokens: new Map([[MOBILE_TOKEN, 'mobile']]),
      redactor: createRedactor(redactionKey(TOKEN), {}),
      budgets: createBudgets(
        { projects: { payments: { tokens: 100, per: 'day' }, mobile: { tokens: 1000, per: 'month' } }, file: 'deploy/compose/llm-gateway.yaml' },
        await fileUsage(join(dir, 'usage.json')),
      ),
      audit: await createAuditLog(join(dir, 'audit')),
      cache: createCache({ ttlSeconds: 600 }),
      log: (e) => logs.push(e),
      now: () => NOW,
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((ok) => server.close(() => ok()));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('refuses a project over its budget, saying how to raise the limit (done when)', async () => {
    const payments = new GatewayClient({ url, token: TOKEN, project: 'payments' });
    await payments.complete(ask('first'));
    await payments.complete(ask('second')); // 120 of 100: the call that crossed the limit finished
    const before = asked.length;

    const res = await fetch(`${url}/v1/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-chainwright-project': 'payments', 'content-type': 'application/json' },
      body: JSON.stringify(ask('third')),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), String(9 * 3600), 'seconds until midnight UTC');
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'budget_reached');
    assert.equal(
      body.error.message,
      'Budget reached: Project payments has used 120 of 100 AI tokens today (27 November 2026, UTC). It resets on 28 November 2026. ' +
        'To raise the limit, change budget.projects.payments.tokens in deploy/compose/llm-gateway.yaml on the LLM gateway and restart it.',
    );
    assert.equal(asked.length, before, 'the provider was not called');

    await assert.rejects(payments.complete(ask('fourth')), (e: unknown) => e instanceof LlmError && e.code === 'budget_reached' && /To raise the limit/.test(e.message));
    assert.equal(logs.at(-1)?.error, 'budget_reached');
    assert.equal(logs.at(-1)?.project, 'payments');

    // Other projects are not affected.
    await new GatewayClient({ url, token: TOKEN, project: 'other' }).complete(ask('first'));
  });

  it('shows the budget message from cw author --gateway --project', async () => {
    await writeFile(join(dir, 'b.flow.yaml'), FLOW);
    const io = fakeIo(dir, { CW_GATEWAY_TOKEN: TOKEN });
    const code = await main(['author', 'b.flow.yaml', '--gateway', url, '--project', 'payments'], io);
    assert.equal(code, 1);
    assert.match(io.lines.join('\n'), /Budget reached: Project payments has used 120 of 100 AI tokens today.*To raise the limit, change budget\.projects\.payments\.tokens/);

    const plain = fakeIo(dir, {});
    assert.equal(await main(['author', 'b.flow.yaml', '--project', 'payments'], plain), 2);
    assert.match(plain.errors.join('\n'), /A project is only used with the LLM gateway.*Add --gateway/);
  });

  it('ties project tokens to their project', async () => {
    const mobile = new GatewayClient({ url, token: MOBILE_TOKEN });
    await mobile.complete(ask('from mobile'));
    assert.equal(logs.at(-1)?.project, 'mobile', 'no header needed');

    await assert.rejects(new GatewayClient({ url, token: MOBILE_TOKEN, project: 'payments' }).complete(ask('x')), (e: unknown) => {
      assert.ok(e instanceof LlmError);
      assert.equal(e.code, 'permission');
      assert.match(e.message, /This token belongs to project mobile, so it cannot make calls for payments/);
      return true;
    });
    const bad = await fetch(`${url}/v1/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-chainwright-project': 'not a slug', 'content-type': 'application/json' },
      body: JSON.stringify(ask('x')),
    });
    assert.equal(bad.status, 400);
  });

  it('answers a repeated request from the cache, without a provider call or budget use', async () => {
    const mobile = new GatewayClient({ url, token: MOBILE_TOKEN });
    const first = await mobile.complete(ask('cache me, phone 0712345678'));
    const calls = asked.length;
    const post = (headers: Record<string, string> = {}) =>
      fetch(`${url}/v1/complete`, {
        method: 'POST',
        headers: { authorization: `Bearer ${MOBILE_TOKEN}`, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(ask('cache me, phone 0712345678')),
      });
    const again = await post();
    assert.equal(again.headers.get('x-cw-cache'), 'hit');
    assert.deepEqual(await again.json(), first);
    assert.equal(asked.length, calls);
    assert.equal(logs.at(-1)?.cached, true);
    assert.equal(logs.at(-1)?.inputTokens, 0);

    const fresh = await post({ 'cache-control': 'no-cache' });
    assert.equal(fresh.headers.get('x-cw-cache'), 'miss');
    assert.equal(asked.length, calls + 1, 'Cache-Control: no-cache asks the provider again');
  });

  it('keeps an audit log of every call, with personal data only as placeholders', async () => {
    await new GatewayClient({ url, token: TOKEN, project: 'audited' }).complete(ask('Pay Mr John Kamau on 0712345678'));
    const lines = await auditLines();
    const last = lines.at(-1);
    assert.ok(last);
    assert.equal(last.project, 'audited');
    assert.equal(last.status, 200);
    assert.equal(last.inputTokens, 40);
    assert.match(last.request?.messages[0]?.content ?? '', /Pay Mr \[NAME_[0-9a-f]+\] on \[PHONE_[0-9a-f]+\]/);
    assert.match(last.reply?.text ?? '', /users\/1/);
    assert.deepEqual(last.redacted, { name: 1, phone: 1 });
    assert.equal(last.id, logs.at(-1)?.id);

    const all = JSON.stringify(lines);
    assert.ok(!all.includes('Kamau') && !all.includes('0712345678'), 'no personal data in the audit log');
    assert.ok(lines.some((l) => l.error === 'budget_reached' && l.status === 429), 'refusals are audited');
    assert.ok(lines.some((l) => l.cached === true), 'cache hits are audited');
  });
});
