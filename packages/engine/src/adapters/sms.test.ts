/**
 * The SMS channel (ADR 0045) against a small inbox in the test that answers like Telco Sim's inbox API.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { EngineError } from '../errors.js';
import { runFlow, runNextStep, startRun, stepTimeBudget } from '../runner.js';
import { HttpAdapter } from './http.js';
import { AdapterRegistry } from './registry.js';
import { parseSmsConfig, SmsAdapter, type SmsConfig } from './sms.js';

const TOKEN = 'inbox-token';

interface Stored {
  id: string;
  from: string;
  to: string;
  text: string;
  at: number;
}

describe('SMS channel', () => {
  let server: Server;
  let inbox = '';
  let messages: Stored[] = [];
  let queries: URLSearchParams[] = [];
  /** How far the inbox's clock is ahead of this machine's. */
  let skewMs = 0;

  const send = (to: string, text: string, from = 'DemoMoney'): void => {
    messages.push({ id: `m${messages.length + 1}`, from, to, text, at: Date.now() + skewMs });
  };
  const sendLater = (ms: number, to: string, text: string, from?: string): void => {
    setTimeout(() => send(to, text, from), ms).unref();
  };

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://inbox');
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end('{"error":"unauthorized"}');
      if (req.method === 'POST' && url.pathname === '/send') {
        send(url.searchParams.get('to') ?? '', url.searchParams.get('text') ?? '');
        return void res.writeHead(201).end('{}');
      }
      if (url.pathname !== '/api/messages') return void res.writeHead(404).end('not here');
      queries.push(url.searchParams);
      const serverNow = Date.now() + skewMs;
      const q = url.searchParams;
      let since = q.get('since') ? Date.parse(q.get('since')!) : undefined;
      if (since !== undefined && q.get('now')) since += serverNow - Date.parse(q.get('now')!);
      const found = messages
        .filter((m) => m.to === q.get('to')?.replace(/^\+/, '') && (since === undefined || m.at >= since))
        .reverse()
        .slice(0, Number(q.get('limit') ?? 50))
        .map(({ at, ...m }) => ({ ...m, receivedAt: new Date(at).toISOString(), via: 'http' }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ now: new Date(serverNow).toISOString(), messages: found }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    inbox = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    messages = [];
    queries = [];
    skewMs = 0;
  });

  const adapters = (config: SmsConfig | undefined = parseSmsConfig({ inbox, tokenSecret: 'telco_sim_token', pollInterval: '50ms' }), secrets: Record<string, string> = { telco_sim_token: TOKEN }) =>
    new AdapterRegistry().register(new SmsAdapter(config, secrets));

  const flow = (waitFor: string, extra = ''): Flow => {
    const parsed = parseFlow(`
id: test.sms
flow: Wait for an SMS
steps:
  - id: receipt
    channel: sms
    waitFor: ${waitFor}
${extra}`);
    if (!parsed.flow) throw new Error(parsed.issues.map((i) => i.message).join('; '));
    return parsed.flow;
  };

  it('waits for the message, returns its fields, and lets regex extraction read the text', async () => {
    sendLater(150, '254700000001', 'Your code is 482913. It expires in 5 minutes.');
    const result = await runFlow(
      flow('{ to: "254700000001", contains: "code", timeout: 3s }', '    extract:\n      otp: "regex:code is (\\\\d{6})"\n    assert:\n      from: DemoMoney'),
      { adapters: adapters() },
    );
    const step = result.steps[0];
    assert.equal(result.status, 'passed', step?.message);
    assert.equal(step?.extracted.otp, '482913');
    assert.equal(step?.evidence[0]?.label, 'SMS received');
    assert.match(step?.evidence[0]?.content ?? '', /^From: DemoMoney\nTo: 254700000001\nReceived: .+\n\nYour code is 482913/);
    assert.ok(queries.length >= 2, 'it looked more than once');
    assert.ok(queries.every((q) => q.get('since') && q.get('now')), 'every look sends since and now');
  });

  it('ignores messages from before the run started, and fails with the latest messages as evidence', async () => {
    send('254700000001', 'Old receipt TX0001');
    const result = await runFlow(flow('{ to: "254700000001", contains: "TX", timeout: 300ms }'), { adapters: adapters() });
    const step = result.steps[0];
    assert.equal(step?.status, 'failed');
    assert.equal(step?.message, 'No SMS to 254700000001 containing "TX" arrived within 300ms.');
    assert.equal(step?.evidence[0]?.label, 'Latest SMS to 254700000001');
    assert.match(step?.evidence[0]?.content ?? '', /Old receipt TX0001/);
  });

  it('says so in the evidence when nothing at all was sent to the number', async () => {
    const result = await runFlow(flow('{ to: "254700000009", from: Bank, timeout: 100ms }'), { adapters: adapters() });
    assert.equal(result.steps[0]?.message, 'No SMS to 254700000009 from Bank arrived within 100ms.');
    assert.match(result.steps[0]?.evidence[0]?.content ?? '', /^No SMS to 254700000009 is in the inbox at all\. Check that the system under test sends its SMS to http/);
  });

  it('matches from and contains, and picks the earliest message that matches', async () => {
    sendLater(50, '254700000001', 'Promo: 50% off', 'Shop');
    sendLater(80, '254700000001', 'Receipt TX1 for KES 500');
    sendLater(110, '254700000001', 'Receipt TX2 for KES 900');
    const result = await runFlow(
      flow('{ to: "+254700000001", from: "DemoMoney", contains: "Receipt", timeout: 2s }', '    assert:\n      text: "contains:TX"'),
      { adapters: new AdapterRegistry().register(new SmsAdapter(parseSmsConfig({ inbox, tokenSecret: 'telco_sim_token', pollInterval: '200ms' }), { telco_sim_token: TOKEN })) },
    );
    assert.equal(result.status, 'passed', result.steps[0]?.message);
    assert.match(String(result.steps[0]?.evidence[0]?.content), /Receipt TX1/);
  });

  it('counts a message an earlier step caused, and never gives two steps the same message', async () => {
    const parsed = parseFlow(`
id: test.sms-two
flow: Two codes
steps:
  - id: trigger
    channel: api
    request:
      method: POST
      url: ${inbox}/send?to=254700000001&text=code%201111
      headers: { authorization: "Bearer ${TOKEN}" }
  - id: first
    channel: sms
    waitFor: { to: "254700000001", contains: code, timeout: 2s }
  - id: second
    channel: sms
    waitFor: { to: "254700000001", contains: code, timeout: 2s }
`);
    sendLater(300, '254700000001', 'code 2222');
    const registry = adapters().register(new HttpAdapter());
    const result = await runFlow(parsed.flow!, { adapters: registry });
    assert.equal(result.status, 'passed', result.steps.map((s) => s.message).join('; '));
    assert.match(String(result.steps[1]?.evidence[0]?.content), /code 1111/);
    assert.match(String(result.steps[2]?.evidence[0]?.content), /code 2222/);
  });

  it('counts a message that arrives between retries', async () => {
    sendLater(350, '254700000001', 'Late receipt');
    const result = await runFlow(flow('{ to: "254700000001", timeout: 150ms }', '    retry: { attempts: 2, delay: 400ms }'), { adapters: adapters() });
    assert.equal(result.status, 'passed', result.steps[0]?.message);
    assert.equal(result.steps[0]?.attempts, 2);
  });

  it('lets the inbox correct for a clock that runs ahead', async () => {
    skewMs = 60_000;
    sendLater(100, '254700000001', 'Sent while the inbox clock runs a minute ahead');
    const result = await runFlow(flow('{ to: "254700000001", timeout: 2s }'), { adapters: adapters() });
    assert.equal(result.status, 'passed', result.steps[0]?.message);
  });

  it('stops with a plain error for a missing section, a missing secret, a refused token and an unreachable inbox', async () => {
    const run = async (a: AdapterRegistry) => (await runFlow(flow('{ to: "1", timeout: 100ms }'), { adapters: a })).steps[0];
    let step = await run(new AdapterRegistry().register(new SmsAdapter(undefined)));
    assert.equal(step?.status, 'error');
    assert.match(step?.message ?? '', /^SMS steps need an sms: section in the environment/);
    step = await run(adapters(parseSmsConfig({ inbox, tokenSecret: 'telco_sim_token' }), {}));
    assert.match(step?.message ?? '', /names the secret "telco_sim_token", which is not set\. Add it \(for the CLI: CW_SECRET_TELCO_SIM_TOKEN\)/);
    step = await run(adapters(parseSmsConfig({ inbox, tokenSecret: 'telco_sim_token' }), { telco_sim_token: 'wrong' }));
    assert.equal(step?.status, 'error');
    assert.match(step?.message ?? '', /^The SMS inbox refused the token/);
    step = await run(adapters(parseSmsConfig({ inbox: 'http://127.0.0.1:9', tokenSecret: 'telco_sim_token' })));
    assert.equal(step?.status, 'error');
    assert.match(step?.message ?? '', /^Could not reach the SMS inbox at http:\/\/127\.0\.0\.1:9/);
  });

  it('in orchestrated runs, hands a long wait back after a short check and continues it with the same deadline', async () => {
    const parsed = parseFlow(`
id: test.sms-durable
flow: Long wait
steps:
  - id: first
    channel: sms
    waitFor: { to: "254700000001", contains: code, timeout: 2m }
  - id: second
    channel: sms
    waitFor: { to: "254700000001", contains: code, timeout: 2m }
`);
    const f = parsed.flow!;
    // Each call gets fresh adapters, as each activity does on a different worker.
    const call = (state: ReturnType<typeof startRun>) => runNextStep(f, state, { adapters: adapters(), durableRetries: true });
    let state = startRun(f);
    const started = Date.now();
    const first = await call(state);
    assert.ok(first);
    assert.equal(first.retryInMs, 10_000, 'the orchestrator waits 10 seconds in a timer');
    assert.ok(Date.now() - started < 8_000, 'the check took about 5 seconds, not the whole wait');
    assert.equal(first.result.attempts, 0, 'the attempt has not ended');
    assert.equal(first.state.next, 0);
    const waitUntil = Date.parse(first.state.attempt?.waitUntil ?? '');
    assert.ok(Math.abs(waitUntil - (started + 120_000)) < 1_000, 'the deadline is two minutes after the first check');
    state = first.state;

    send('254700000001', 'code 1111');
    send('254700000001', 'code 2222');
    const second = await call(state);
    assert.equal(second?.result.status, 'passed', second?.result.message);
    assert.equal(second?.result.attempts, 1);
    assert.equal(second?.retryInMs, undefined);
    assert.deepEqual(second?.state.memory, { sms: { taken: ['m1'] } }, 'the matched message is kept in the run state');
    assert.equal(second?.state.attempt, undefined);

    const third = await call(second!.state);
    assert.equal(third?.result.status, 'passed', third?.result.message);
    assert.match(String(third?.result.evidence[0]?.content), /code 2222/, 'a new adapter still skips the message the first step took');
    assert.equal(stepTimeBudget(f.steps[0]!, undefined, { durableRetries: true }), 35_000, 'one call waits at most 30 seconds plus 5');
  });

  it('gives an SMS step its wait plus 5 seconds, 30 seconds by default', () => {
    const steps = (w: string) => flow(w).steps[0]!;
    assert.equal(stepTimeBudget(steps('{ to: "1" }')), 35_000);
    assert.equal(stepTimeBudget(steps('{ to: "1", timeout: 2m }')), 125_000);
  });
});

describe('parseSmsConfig', () => {
  it('fills in the protocol and poll interval, and explains bad settings', () => {
    assert.equal(parseSmsConfig(undefined), undefined);
    assert.deepEqual(parseSmsConfig({ inbox: 'http://telco-sim:8072', tokenSecret: 'telco_sim_token' }), {
      inbox: 'http://telco-sim:8072',
      protocol: 'telco-sim',
      tokenSecret: 'telco_sim_token',
      pollInterval: '1s',
    });
    assert.throws(() => parseSmsConfig({ inbox: 'telco-sim' }), (e: unknown) => e instanceof EngineError && /^sms\.inbox: Use the full address/.test(e.message));
    assert.throws(() => parseSmsConfig({ inbox: 'http://x', pollInterval: 'often' }), /^EngineError: sms\.pollInterval: Use a duration/);
    assert.throws(() => parseSmsConfig({ inbox: 'http://x', token: 'abc' }), /^EngineError: sms: Unrecognized key/);
  });
});
