/**
 * Demo Money's Postgres store. It creates its own database (`demo_money` by default) on the server it is given, so
 * it can share the Compose stack's Postgres without touching Chainwright's tables.
 */
import pg from 'pg';
import { SEED_AGENTS, SEED_WALLETS, type Agent, type DemoStore, type NewTransaction, type Transaction, type Wallet } from './store.js';

export interface PgSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** When set, a read-only login `demo_money_reader` with this password is kept, for flows' database steps. */
  readerPassword?: string;
}

/** The read-only login flows use to check balances. */
export const READER_ROLE = 'demo_money_reader';

const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

interface TransactionRow {
  ref: string;
  kind: Transaction['kind'];
  msisdn: string;
  agent: string | null;
  counterparty: string | null;
  amount: number;
  fee: number;
  debit: number;
  state: Transaction['state'];
  created_at: Date;
}

const toTransaction = (r: TransactionRow): Transaction => ({
  ref: r.ref,
  kind: r.kind,
  msisdn: r.msisdn,
  agent: r.agent,
  counterparty: r.counterparty,
  amount: r.amount,
  fee: r.fee,
  debit: r.debit,
  state: r.state,
  createdAt: r.created_at.toISOString(),
});

export class PgStore implements DemoStore {
  private pool: pg.Pool | undefined;

  constructor(private readonly settings: PgSettings) {
    if (!DATABASE_NAME.test(settings.database)) {
      throw new Error(`The database name "${settings.database}" is not allowed. Use lower-case letters, digits and underscores.`);
    }
  }

  private get db(): pg.Pool {
    if (!this.pool) throw new Error('Call init() first.');
    return this.pool;
  }

  async init(): Promise<void> {
    const { database, readerPassword, ...server } = this.settings;
    // Create the demo's own database the first time, from the server's maintenance database.
    const admin = new pg.Client({ ...server, database: 'postgres' });
    await admin.connect();
    try {
      const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
      if (found.rowCount === 0) await admin.query(`CREATE DATABASE ${database}`);
      if (readerPassword) {
        const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [READER_ROLE]);
        const password = admin.escapeLiteral(readerPassword);
        await admin.query(`${role.rowCount === 0 ? 'CREATE' : 'ALTER'} ROLE ${READER_ROLE} LOGIN PASSWORD ${password}`);
      }
    } finally {
      await admin.end();
    }
    this.pool = new pg.Pool({ ...server, database, max: 5 });
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS wallets (msisdn text PRIMARY KEY, name text NOT NULL, balance integer NOT NULL, pin text NOT NULL);
      CREATE TABLE IF NOT EXISTS agents (code text PRIMARY KEY, name text NOT NULL);
      CREATE TABLE IF NOT EXISTS transactions (
        ref text PRIMARY KEY, msisdn text NOT NULL REFERENCES wallets, agent text NOT NULL REFERENCES agents,
        amount integer NOT NULL, fee integer NOT NULL, debit integer NOT NULL, state text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      -- Transfers and airtime (build plan 13.2); a database made before them holds only cash-outs.
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'CASH_OUT';
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS counterparty text;
      ALTER TABLE transactions ALTER COLUMN agent DROP NOT NULL;`);
    if (readerPassword) {
      await this.db.query(`GRANT CONNECT ON DATABASE ${database} TO ${READER_ROLE}; GRANT USAGE ON SCHEMA public TO ${READER_ROLE};
        GRANT SELECT ON wallets, agents, transactions TO ${READER_ROLE};`);
    }
    await this.seed(false);
  }

  private async seed(overwrite: boolean): Promise<void> {
    for (const w of SEED_WALLETS) {
      await this.db.query(
        `INSERT INTO wallets (msisdn, name, balance, pin) VALUES ($1, $2, $3, $4)
         ON CONFLICT (msisdn) DO ${overwrite ? 'UPDATE SET name = EXCLUDED.name, balance = EXCLUDED.balance, pin = EXCLUDED.pin' : 'NOTHING'}`,
        [w.msisdn, w.name, w.balance, w.pin],
      );
    }
    for (const a of SEED_AGENTS) {
      await this.db.query('INSERT INTO agents (code, name) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING', [a.code, a.name]);
    }
  }

  async wallet(msisdn: string): Promise<Wallet | undefined> {
    const r = await this.db.query<Wallet>('SELECT msisdn, name, balance, pin FROM wallets WHERE msisdn = $1', [msisdn]);
    return r.rows[0];
  }

  async agent(code: string): Promise<Agent | undefined> {
    const r = await this.db.query<Agent>('SELECT code, name FROM agents WHERE code = $1', [code]);
    return r.rows[0];
  }

  async pay(t: NewTransaction): Promise<'ok' | 'insufficient'> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const debited = await client.query('UPDATE wallets SET balance = balance - $2 WHERE msisdn = $1 AND balance >= $2', [t.msisdn, t.debit]);
      if (debited.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'insufficient';
      }
      if (t.kind === 'TRANSFER' && t.counterparty) {
        await client.query('UPDATE wallets SET balance = balance + $2 WHERE msisdn = $1', [t.counterparty, t.amount]);
      }
      await client.query(
        `INSERT INTO transactions (ref, kind, msisdn, agent, counterparty, amount, fee, debit, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'COMPLETED')`,
        [t.ref, t.kind, t.msisdn, t.agent, t.counterparty, t.amount, t.fee, t.debit],
      );
      await client.query('COMMIT');
      return 'ok';
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async transaction(ref: string): Promise<Transaction | undefined> {
    const r = await this.db.query<TransactionRow>('SELECT * FROM transactions WHERE ref = $1', [ref]);
    return r.rows[0] ? toTransaction(r.rows[0]) : undefined;
  }

  async reverse(ref: string): Promise<Transaction | 'already' | undefined> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query<TransactionRow>('SELECT * FROM transactions WHERE ref = $1 FOR UPDATE', [ref]);
      const row = r.rows[0];
      if (!row || row.state === 'REVERSED') {
        await client.query('ROLLBACK');
        return row ? 'already' : undefined;
      }
      await client.query(`UPDATE transactions SET state = 'REVERSED' WHERE ref = $1`, [ref]);
      await client.query('UPDATE wallets SET balance = balance + $2 WHERE msisdn = $1', [row.msisdn, row.debit]);
      if (row.kind === 'TRANSFER' && row.counterparty) {
        await client.query('UPDATE wallets SET balance = balance - $2 WHERE msisdn = $1', [row.counterparty, row.amount]);
      }
      await client.query('COMMIT');
      return toTransaction({ ...row, state: 'REVERSED' });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async transactionsFor(agent: string): Promise<Transaction[]> {
    const r = await this.db.query<TransactionRow>('SELECT * FROM transactions WHERE agent = $1 ORDER BY created_at DESC, ref', [agent]);
    return r.rows.map(toTransaction);
  }

  async walletTransactions(msisdn: string, limit: number): Promise<Transaction[]> {
    const r = await this.db.query<TransactionRow>(
      'SELECT * FROM transactions WHERE msisdn = $1 ORDER BY created_at DESC, ref LIMIT $2',
      [msisdn, limit],
    );
    return r.rows.map(toTransaction);
  }

  async reset(): Promise<void> {
    await this.db.query('DELETE FROM transactions');
    await this.seed(true);
  }

  async close(): Promise<void> {
    await this.pool?.end();
    this.pool = undefined;
  }
}
