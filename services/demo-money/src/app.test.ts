/** Demo Money's API and agent portal (build plan slice 7.1a), with the in-memory store. */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { DemoMoney, feeFor, transferFeeFor } from './app.js';
import { MemoryStore } from './store.js';

const TOKEN = 'test-api-token';
const AGENT_PASSWORD = 'test-portal-password';

describe('Demo Money', () => {
  const store = new MemoryStore();
  let server: Server;
  let base = '';

  before(async () => {
    await store.init();
    server = new DemoMoney({ store, apiToken: TOKEN, agentPassword: AGENT_PASSWORD }).server();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(async () => {
    await api('PUT', '/api/admin/fault', { fault: 'none' });
    await api('POST', '/api/admin/reset');
  });

  async function api(method: string, path: string, body?: unknown, token = TOKEN): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  const cashOut = (over: Record<string, unknown> = {}) => api('POST', '/api/cash-outs', { msisdn: '254700000001', agent: '40211', amount: 500, pin: '1357', ...over });

  it('pays out, charges the fee from the table, and shows the transaction', async () => {
    assert.equal(feeFor(1000), 10);
    assert.equal(feeFor(1001), 25);
    const paid = await cashOut();
    assert.equal(paid.status, 201);
    assert.equal(paid.body.state, 'COMPLETED');
    assert.equal(paid.body.fee, 10);
    const ref = paid.body.ref as string;
    assert.match(ref, /^TX[A-Z2-9]{8}$/);
    assert.equal((await store.wallet('254700000001'))?.balance, 5000 - 510);

    const shown = await api('GET', `/api/transactions/${ref}`);
    assert.equal(shown.status, 200);
    assert.equal(shown.body.state, 'COMPLETED');
    assert.equal(shown.body.amount, 500);
    assert.equal('debit' in shown.body, false, 'what was really taken is not shown');
  });

  it('refuses a wrong token, PIN, amount, wallet or agent, and money the wallet does not hold', async () => {
    assert.equal((await api('GET', '/api/transactions/TX1', undefined, 'wrong')).status, 401);
    assert.equal((await cashOut({ pin: '0000' })).status, 403);
    assert.equal((await cashOut({ amount: 10 })).status, 400);
    assert.equal((await cashOut({ amount: 12.5 })).status, 400);
    assert.equal((await cashOut({ msisdn: '254799999999' })).status, 404);
    assert.equal((await cashOut({ agent: '99999' })).status, 404);
    const poor = await cashOut({ msisdn: '254700000003', pin: '9753' });
    assert.equal(poor.status, 409);
    assert.match(poor.body.error ? JSON.stringify(poor.body.error) : '', /does not hold 510/);
    assert.equal((await store.wallet('254700000003'))?.balance, 120, 'nothing taken');
    assert.equal((await api('GET', '/api/nothing')).status, 404);
  });

  it('reverses a withdrawal once, giving back what was taken', async () => {
    const ref = (await cashOut()).body.ref as string;
    const reversed = await api('POST', '/api/admin/reversals', { ref });
    assert.deepEqual(reversed.body, { ref, state: 'REVERSED', refunded: 510 });
    assert.equal((await store.wallet('254700000001'))?.balance, 5000);
    assert.equal((await api('POST', '/api/admin/reversals', { ref })).status, 409);
    assert.equal((await api('POST', '/api/admin/reversals', { ref: 'TXNOPE' })).status, 404);
  });

  it('with the double-fee fault, takes the fee twice but reports the normal fee', async () => {
    assert.equal((await api('PUT', '/api/admin/fault', { fault: 'everything' })).status, 400);
    assert.deepEqual((await api('PUT', '/api/admin/fault', { fault: 'double-fee' })).body, { fault: 'double-fee' });
    const paid = await cashOut();
    assert.equal(paid.body.fee, 10);
    assert.equal((await store.wallet('254700000001'))?.balance, 5000 - 520);
    const health = (await (await fetch(`${base}/health`)).json()) as { fault: string };
    assert.equal(health.fault, 'double-fee');
    assert.deepEqual((await api('POST', '/api/admin/reversals', { ref: paid.body.ref })).body.refunded, 520);
  });

  const transfer = (over: Record<string, unknown> = {}) => api('POST', '/api/transfers', { msisdn: '254700000001', to: '254700000002', amount: 300, pin: '1357', ...over });
  const airtime = (over: Record<string, unknown> = {}) => api('POST', '/api/airtime', { msisdn: '254700000001', amount: 100, pin: '1357', ...over });

  it('sends money to another wallet with the transfer fee, and a reversal moves it back (13.2)', async () => {
    assert.equal(transferFeeFor(1000), 5);
    assert.equal(transferFeeFor(1001), 15);
    const sent = await transfer();
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.fee, 5);
    assert.equal(sent.body.message, `Ref ${sent.body.ref as string}: 300 sent to 254700000002.`);
    assert.equal((await store.wallet('254700000001'))?.balance, 5000 - 305);
    assert.equal((await store.wallet('254700000002'))?.balance, 2500 + 300);
    const shown = await api('GET', `/api/transactions/${sent.body.ref as string}`);
    assert.equal(shown.body.kind, 'TRANSFER');
    assert.equal(shown.body.counterparty, '254700000002');
    assert.equal(shown.body.agent, null);

    assert.deepEqual((await api('POST', '/api/admin/reversals', { ref: sent.body.ref })).body, { ref: sent.body.ref, state: 'REVERSED', refunded: 305 });
    assert.equal((await store.wallet('254700000001'))?.balance, 5000);
    assert.equal((await store.wallet('254700000002'))?.balance, 2500);
  });

  it('refuses a transfer to no wallet, to the same wallet, outside the limits or with a wrong PIN', async () => {
    const unknown = await transfer({ to: '254799999999' });
    assert.equal(unknown.status, 404);
    assert.match(JSON.stringify(unknown.body), /254799999999 has no Demo Money wallet/);
    assert.equal((await transfer({ to: '254700000001' })).status, 400);
    assert.equal((await transfer({ amount: 5 })).status, 400);
    assert.equal((await transfer({ pin: '0000' })).status, 403);
    assert.equal((await transfer({ msisdn: '254700000003', pin: '9753' })).status, 409);
    assert.equal((await store.wallet('254700000002'))?.balance, 2500, 'nothing arrived');
  });

  it('buys airtime for the customer or another number, with no fee, and reverses it', async () => {
    const own = await airtime();
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.deepEqual([own.body.fee, own.body.phone], [0, '254700000001']);
    const other = await airtime({ phone: '254711222333', amount: 50 });
    assert.equal(other.body.phone, '254711222333');
    assert.equal((await store.wallet('254700000001'))?.balance, 5000 - 150);
    const shown = await api('GET', `/api/transactions/${other.body.ref as string}`);
    assert.deepEqual([shown.body.kind, shown.body.counterparty], ['AIRTIME', '254711222333']);
    assert.equal((await api('POST', '/api/admin/reversals', { ref: other.body.ref })).body.refunded, 50);
    assert.equal((await airtime({ phone: '0711222333' })).status, 400);
    assert.equal((await airtime({ amount: 20000 })).status, 400);
  });

  it('lets an agent log in to the portal and see their transactions', async () => {
    const ref = (await cashOut()).body.ref as string;
    assert.equal((await fetch(`${base}/portal/transactions`, { redirect: 'manual' })).headers.get('location'), '/portal/login', 'signed out');

    const login = (agent: string, password: string) =>
      fetch(`${base}/portal/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ agent, password }).toString(),
      });
    const wrong = await login('40211', 'nope');
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /The agent number or password is wrong/);

    const ok = await login('40211', AGENT_PASSWORD);
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/portal/home');
    const session = (ok.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.match(session, /^dm_session=/);
    const home = await (await fetch(`${base}/portal/home`, { headers: { cookie: session } })).text();
    assert.match(home, /Welcome, Riverside Shop/);
    const history = await (await fetch(`${base}/portal/transactions`, { headers: { cookie: session } })).text();
    assert.match(history, new RegExp(`<tr><td>${ref}</td><td>254700000001</td><td>500</td><td>10</td><td>Completed</td></tr>`));
  });
});
