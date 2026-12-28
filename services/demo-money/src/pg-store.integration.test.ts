/**
 * Demo Money's Postgres store (build plan 13.2): transfers credit the recipient and reversals take it back, airtime
 * records the phone number, and a database made before transfers is brought up to date. Needs Postgres
 * (CW_TEST_PG_HOST).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { PgStore } from './pg-store.js';

const server = process.env.CW_TEST_PG_HOST
  ? {
      host: process.env.CW_TEST_PG_HOST,
      port: Number(process.env.CW_TEST_PG_PORT ?? 5432),
      user: process.env.CW_TEST_PG_USER ?? 'postgres',
      password: process.env.CW_TEST_PG_PASSWORD ?? '',
    }
  : undefined;
const DATABASE = 'demo_money_store_test';

async function onAdmin(sql: string): Promise<void> {
  const admin = new pg.Client({ ...server, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

describe('Demo Money Postgres store (integration)', { skip: server ? false : 'set CW_TEST_PG_HOST to run' }, () => {
  let store: PgStore;

  before(async () => {
    // A database as Demo Money made it before 13.2: transactions had no kind and always an agent.
    await onAdmin(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await onAdmin(`CREATE DATABASE ${DATABASE}`);
    const old = new pg.Client({ ...server, database: DATABASE });
    await old.connect();
    await old.query(`
      CREATE TABLE wallets (msisdn text PRIMARY KEY, name text NOT NULL, balance integer NOT NULL, pin text NOT NULL);
      CREATE TABLE agents (code text PRIMARY KEY, name text NOT NULL);
      CREATE TABLE transactions (
        ref text PRIMARY KEY, msisdn text NOT NULL REFERENCES wallets, agent text NOT NULL REFERENCES agents,
        amount integer NOT NULL, fee integer NOT NULL, debit integer NOT NULL, state text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO wallets VALUES ('254700000001', 'Amina Otieno', 4490, '1357');
      INSERT INTO agents VALUES ('40211', 'Riverside Shop');
      INSERT INTO transactions (ref, msisdn, agent, amount, fee, debit, state) VALUES ('TXOLD', '254700000001', '40211', 500, 10, 510, 'COMPLETED');`);
    await old.end();
    store = new PgStore({ ...(server as NonNullable<typeof server>), database: DATABASE });
    await store.init();
  });
  after(async () => {
    await store?.close();
    await onAdmin(`DROP DATABASE IF EXISTS ${DATABASE}`);
  });

  it('keeps the cash-outs a database made before transfers holds', async () => {
    const t = await store.transaction('TXOLD');
    assert.deepEqual([t?.kind, t?.agent, t?.counterparty], ['CASH_OUT', '40211', null]);
  });

  it('moves a transfer to the recipient, and a reversal moves it back', async () => {
    await store.reset();
    const t = { ref: 'TXP2P', kind: 'TRANSFER' as const, msisdn: '254700000001', agent: null, counterparty: '254700000002', amount: 300, fee: 5, debit: 305 };
    assert.equal(await store.pay(t), 'ok');
    assert.equal((await store.wallet('254700000001'))?.balance, 4695);
    assert.equal((await store.wallet('254700000002'))?.balance, 2800);
    assert.deepEqual((await store.walletTransactions('254700000001', 3)).map((x) => [x.ref, x.kind, x.counterparty]), [['TXP2P', 'TRANSFER', '254700000002']]);
    assert.equal(((await store.reverse('TXP2P')) as { state: string }).state, 'REVERSED');
    assert.equal((await store.wallet('254700000001'))?.balance, 5000);
    assert.equal((await store.wallet('254700000002'))?.balance, 2500);
  });

  it('records airtime for a number with no wallet, and refuses what the wallet does not hold', async () => {
    await store.reset();
    assert.equal(await store.pay({ ref: 'TXAIR', kind: 'AIRTIME', msisdn: '254700000003', agent: null, counterparty: '254711222333', amount: 100, fee: 0, debit: 100 }), 'ok');
    assert.equal((await store.transaction('TXAIR'))?.counterparty, '254711222333');
    assert.equal(await store.pay({ ref: 'TXAIR2', kind: 'AIRTIME', msisdn: '254700000003', agent: null, counterparty: '254711222333', amount: 100, fee: 0, debit: 100 }), 'insufficient');
    assert.equal((await store.wallet('254700000003'))?.balance, 20);
  });
});
