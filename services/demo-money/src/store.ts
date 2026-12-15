/**
 * Where Demo Money keeps wallets, agents and transactions. The service uses Postgres (so flows can check balances
 * with database steps); tests use the in-memory store, which behaves the same.
 */

export interface Wallet {
  msisdn: string;
  name: string;
  /** Whole shillings. */
  balance: number;
  pin: string;
}

export interface Agent {
  code: string;
  name: string;
}

export type TransactionState = 'COMPLETED' | 'REVERSED';

export interface Transaction {
  ref: string;
  msisdn: string;
  agent: string;
  amount: number;
  /** The fee the customer was told. */
  fee: number;
  /** What was really taken from the wallet; reversals give this back. */
  debit: number;
  state: TransactionState;
  createdAt: string;
}

export type NewTransaction = Omit<Transaction, 'state' | 'createdAt'>;

export interface DemoStore {
  /** Creates the tables and the demo wallets and agent when they are missing. */
  init(): Promise<void>;
  wallet(msisdn: string): Promise<Wallet | undefined>;
  agent(code: string): Promise<Agent | undefined>;
  /** Takes `debit` from the wallet and records the transaction, or answers `insufficient` and changes nothing. */
  cashOut(t: NewTransaction): Promise<'ok' | 'insufficient'>;
  transaction(ref: string): Promise<Transaction | undefined>;
  /** Gives the debit back and marks the transaction reversed; `already` when it was reversed before. */
  reverse(ref: string): Promise<Transaction | 'already' | undefined>;
  /** An agent's transactions, newest first. */
  transactionsFor(agent: string): Promise<Transaction[]>;
  /** A wallet's latest transactions, newest first (the USSD mini statement). */
  walletTransactions(msisdn: string, limit: number): Promise<Transaction[]>;
  /** Puts the demo wallets back to their starting balances and removes every transaction. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** The demo's customers and agent. PINs are made-up demo values, not secrets of any real system. */
export const SEED_WALLETS: readonly Wallet[] = [
  { msisdn: '254700000001', name: 'Amina Otieno', balance: 5000, pin: '1357' },
  { msisdn: '254700000002', name: 'Brian Mwangi', balance: 2500, pin: '2468' },
  { msisdn: '254700000003', name: 'Grace Wanjiku', balance: 120, pin: '9753' },
];
export const SEED_AGENTS: readonly Agent[] = [{ code: '40211', name: 'Riverside Shop' }];

export class MemoryStore implements DemoStore {
  private wallets = new Map<string, Wallet>();
  private readonly agents = new Map(SEED_AGENTS.map((a) => [a.code, { ...a }]));
  private transactions: Transaction[] = [];

  async init(): Promise<void> {
    if (this.wallets.size === 0) await this.reset();
  }

  async wallet(msisdn: string): Promise<Wallet | undefined> {
    const w = this.wallets.get(msisdn);
    return w ? { ...w } : undefined;
  }

  async agent(code: string): Promise<Agent | undefined> {
    return this.agents.get(code);
  }

  async cashOut(t: NewTransaction): Promise<'ok' | 'insufficient'> {
    const w = this.wallets.get(t.msisdn);
    if (!w || w.balance < t.debit) return 'insufficient';
    w.balance -= t.debit;
    this.transactions.push({ ...t, state: 'COMPLETED', createdAt: new Date().toISOString() });
    return 'ok';
  }

  async transaction(ref: string): Promise<Transaction | undefined> {
    const t = this.transactions.find((x) => x.ref === ref);
    return t ? { ...t } : undefined;
  }

  async reverse(ref: string): Promise<Transaction | 'already' | undefined> {
    const t = this.transactions.find((x) => x.ref === ref);
    if (!t) return undefined;
    if (t.state === 'REVERSED') return 'already';
    t.state = 'REVERSED';
    const w = this.wallets.get(t.msisdn);
    if (w) w.balance += t.debit;
    return { ...t };
  }

  async transactionsFor(agent: string): Promise<Transaction[]> {
    return this.transactions.filter((t) => t.agent === agent).reverse().map((t) => ({ ...t }));
  }

  async walletTransactions(msisdn: string, limit: number): Promise<Transaction[]> {
    return this.transactions
      .filter((t) => t.msisdn === msisdn)
      .reverse()
      .slice(0, limit)
      .map((t) => ({ ...t }));
  }

  async reset(): Promise<void> {
    this.wallets = new Map(SEED_WALLETS.map((w) => [w.msisdn, { ...w }]));
    this.transactions = [];
  }

  async close(): Promise<void> {}
}
