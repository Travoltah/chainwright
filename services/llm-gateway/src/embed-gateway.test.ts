/**
 * Build plan slice 12.3b, done when: with a stand-in provider, an embed call returns its vectors with personal data
 * redacted before it is sent, counts against the project's budget and is audited; without an `embed:` section the
 * gateway answers `embed_not_configured`.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { GatewayClient, LlmError, type EmbedRequest, type Embedder, type LlmClient } from '@chainwright/llm';
import { createAuditLog, type AuditEntry } from './audit.js';
import { createBudgets, fileUsage } from './budgets.js';
import { parseGatewayFile } from './config.js';
import { memoryLedger } from './ledger.js';
import { createRedactor, redactionKey } from './redaction/redactor.js';
import { createGateway, type CallLog } from './server.js';

const TOKEN = 'gateway-test-token-0123456789';
const NOW = new Date('2026-12-24T10:00:00Z');

const unusedChat: LlmClient = {
  provider: 'none',
  label: 'None',
  model: 'none',
  complete: async () => {
    throw new Error('not used');
  },
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('embeddings through the gateway (POST /v1/embed)', () => {
  let dir: string;
  let server: Server;
  let url: string;
  const sent: EmbedRequest[] = [];
  const logs: CallLog[] = [];
  const ledger = memoryLedger();
  // Two numbers per text; every call costs 30 input tokens.
  const embedder: Embedder = {
    provider: 'openai-compatible',
    label: 'Stand-in',
    model: 'stand-in-embed',
    embed: async (r) => {
      sent.push(r);
      return { vectors: r.inputs.map((t) => [t.length, 1]), provider: 'openai-compatible', model: 'stand-in-embed', usage: { inputTokens: 30 } };
    },
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-gateway-embed-'));
    server = createGateway({
      token: TOKEN,
      routing: { clientFor: () => unusedChat, describe: () => [] },
      redactor: createRedactor(redactionKey(TOKEN), {}),
      budgets: createBudgets({ projects: { payments: { tokens: 50, per: 'day' } }, file: 'llm-gateway.yaml' }, await fileUsage(join(dir, 'usage.json'))),
      audit: await createAuditLog(join(dir, 'audit')),
      ledger,
      embed: { client: embedder, price: { input: 0.02 } },
      log: (e) => logs.push(e),
      now: () => NOW,
    });
    url = await listen(server);
  });
  after(async () => {
    await new Promise<void>((ok) => server.close(() => ok()));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('returns the vectors, redacts personal data first, counts against the budget and audits the call (done when)', async () => {
    const client = new GatewayClient({ url, token: TOKEN, project: 'payments' });
    const answer = await client.embed({ task: 'heal', inputs: ['button "Log in"', 'link "Email jane.doe@example.com"'] });
    const seen = sent.at(-1)?.inputs ?? [];
    assert.deepEqual(answer.vectors, [[15, 1], [seen[1]?.length, 1]], 'one vector per text, in order');
    assert.equal(answer.model, 'stand-in-embed');

    assert.equal(seen[0], 'button "Log in"');
    assert.match(seen[1] ?? '', /^link "Email \[EMAIL_[0-9a-f]{6,16}\]"$/, 'the provider never sees the address');

    const audit = (await readFile(join(dir, 'audit', '2026-12-24.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as AuditEntry);
    const entry = audit.at(-1);
    assert.equal(entry?.task, 'heal:embed');
    assert.equal(entry?.project, 'payments');
    assert.equal(entry?.inputTokens, 30);
    assert.equal(entry?.redacted?.email, 1);
    assert.ok(!JSON.stringify(audit).includes('jane.doe'), 'the audit log keeps the placeholder');
    assert.ok(Math.abs((entry?.cost ?? 0) - 0.0000006) < 1e-12, 'priced per million input tokens');
    assert.equal(ledger.rows('2026-12-24', '2026-12-24').find((r) => r.model === 'stand-in-embed')?.inputTokens, 30);
    assert.equal(logs.at(-1)?.task, 'heal:embed');

    // 30 tokens used of 50: the next call is allowed and crosses the limit, the one after is refused.
    await client.embed({ task: 'heal', inputs: ['two'] });
    await assert.rejects(client.embed({ task: 'heal', inputs: ['three'] }), (e: unknown) => e instanceof LlmError && e.code === 'budget_reached');
    assert.equal(sent.length, 2, 'the refused call never reached the provider');
  });

  it('refuses requests that are not embed requests, with a plain message', async () => {
    const res = await fetch(`${url}/v1/embed`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'heal', inputs: [] }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'invalid_request');
    assert.match(body.error.message, /^The request is not a valid embed request: inputs: /);
    const anonymous = await fetch(`${url}/v1/embed`, { method: 'POST', body: '{}' });
    assert.equal(anonymous.status, 401);
  });

  it('answers embed_not_configured when the gateway has no embed: section (done when)', async () => {
    const bare = createGateway({ token: TOKEN, routing: { clientFor: () => unusedChat, describe: () => [] }, log: () => undefined });
    const bareUrl = await listen(bare);
    try {
      const res = await fetch(`${bareUrl}/v1/embed`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ task: 'heal', inputs: ['x'] }),
      });
      assert.equal(res.status, 404);
      const body = (await res.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'embed_not_configured');
      assert.match(body.error.message, /Add an embed: section to the gateway file/);
      await assert.rejects(new GatewayClient({ url: bareUrl, token: TOKEN }).embed({ task: 'heal', inputs: ['x'] }), (e: unknown) => e instanceof LlmError && e.code === 'not_configured');
    } finally {
      await new Promise<void>((ok) => bare.close(() => ok()));
    }
  });

  it('reads the embed: section of the gateway file, and explains mistakes', () => {
    const file = parseGatewayFile('embed:\n  baseUrl: http://ollama:11434/v1\n  model: nomic-embed-text\n  price: { input: 0 }\n');
    assert.deepEqual(file.embed, { baseUrl: 'http://ollama:11434/v1', model: 'nomic-embed-text', price: { input: 0 } });
    assert.equal(parseGatewayFile('cache: { enabled: false }\n').embed, undefined);
    assert.throws(() => parseGatewayFile('embed:\n  baseUrl: http://x/v1\n  model: m\n  dimensions: 3\n'), /embed has unknown key\(s\) dimensions\. Embed has baseUrl, model/);
    assert.throws(() => parseGatewayFile('embed:\n  baseUrl: http://x/v1\n'), /embed\.model/);
  });
});
