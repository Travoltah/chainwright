import { randomUUID } from 'node:crypto';
import type { OutboxStatusValue } from '@chainwright/store';
import type { ConnectorContext, ConnectorRegistry } from './connector.js';
import { wait } from './wait.js';

/**
 * The outbox (ADR 0029). Every write to an outside service is first stored as an entry with an idempotency key;
 * a worker then delivers due entries through the connector's sink, retrying with growing waits until it works or
 * the attempts run out. Adding the same key twice returns the first entry, so a retried run, a repeated webhook or
 * two workers never write twice.
 */

export type OutboxStatus = OutboxStatusValue;

export interface OutboxEntry {
  id: string;
  connector: string;
  /** The sink's name, or `notify`. */
  operation: string;
  idempotencyKey: string;
  projectId: string | null;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  /** Deliveries started so far. */
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  lockedUntil: Date | null;
  lastError: string | null;
  /** What the sink returned, for example `{ issueKey: "PAY-12" }`. */
  result: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
}

export interface NewOutboxEntry {
  connector: string;
  operation: string;
  /** Names the write, not the attempt: the same failing flow in the same run always gets the same key. */
  idempotencyKey: string;
  projectId?: string | null;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  /** Do not deliver before this time. */
  notBefore?: Date;
}

/** How one delivery ended. */
export type DeliveryOutcome =
  | { status: 'delivered'; result: Record<string, unknown> | null }
  | { status: 'pending'; nextAttemptAt: Date; error: string }
  | { status: 'dead'; error: string };

/** Where entries are kept: in memory for tests and the CLI, in Postgres for the API (`PostgresOutboxStore`). */
export interface OutboxStore {
  /** Adds an entry, or returns the one already stored under the same connector and key (`created: false`). */
  add(entry: Required<Omit<NewOutboxEntry, 'notBefore'>> & { nextAttemptAt: Date }, now: Date): Promise<{ entry: OutboxEntry; created: boolean }>;
  find(connector: string, idempotencyKey: string): Promise<OutboxEntry | undefined>;
  /**
   * Takes up to `limit` due entries (pending and due, or delivering with a lease that ran out), marks them
   * delivering until `leaseUntil` and counts the attempt. Two workers never take the same entry.
   */
  claim(now: Date, leaseUntil: Date, limit: number): Promise<OutboxEntry[]>;
  /** Records how a delivery ended. False when the entry was claimed again meanwhile; the outcome is then dropped. */
  finish(id: string, attempt: number, outcome: DeliveryOutcome, now: Date): Promise<boolean>;
}

/** Thrown by a sink when trying again cannot help, for example the Jira project does not exist. */
export class PermanentDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentDeliveryError';
  }
}

/** Thrown by a sink when the service asks to wait, for example HTTP 429 with Retry-After. */
export class RetryLaterError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = 'RetryLaterError';
  }
}

export interface RetryPolicy {
  /** Tries before an entry is given up. Default 8 (about an hour of trying). */
  maxAttempts: number;
  /** The wait after the first failure; each later wait doubles. Default 30 seconds. */
  baseDelayMs: number;
  /** The longest wait. Default 1 hour. */
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 60 * 60_000 };

/** The wait after a failed attempt: doubling, capped, and spread between half and all of it so retries do not bunch up. */
export function retryDelay(attempt: number, policy: RetryPolicy = DEFAULT_RETRY, random: () => number = Math.random): number {
  const full = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(full / 2 + (full / 2) * random());
}

const KEY_MAX = 200;

export interface OutboxOptions {
  store: OutboxStore;
  connectors: ConnectorRegistry;
  /** Builds the context a sink gets for one entry: the project's connector settings and its secrets. */
  context(entry: OutboxEntry): Promise<ConnectorContext> | ConnectorContext;
  retry?: Partial<RetryPolicy>;
  /** How long one delivery may take before it counts as failed. Default 60 seconds; the lease is twice this. */
  timeoutMs?: number;
  now?: () => Date;
  random?: () => number;
}

export interface DeliveryReport {
  id: string;
  connector: string;
  operation: string;
  idempotencyKey: string;
  attempt: number;
  outcome: DeliveryOutcome['status'];
  /** False when another worker took the entry over meanwhile, so this outcome was not recorded. */
  recorded: boolean;
  error?: string;
}

export class Outbox {
  private readonly store: OutboxStore;
  private readonly connectors: ConnectorRegistry;
  private readonly contextFor: OutboxOptions['context'];
  private readonly policy: RetryPolicy;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly random: () => number;

  constructor(options: OutboxOptions) {
    this.store = options.store;
    this.connectors = options.connectors;
    this.contextFor = options.context;
    this.policy = { ...DEFAULT_RETRY, ...options.retry };
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
  }

  /** Stores a write for delivery. The same connector and key twice returns the first entry with `created: false`. */
  async enqueue(entry: NewOutboxEntry): Promise<{ entry: OutboxEntry; created: boolean }> {
    const key = entry.idempotencyKey.trim();
    if (!key || key.length > KEY_MAX) throw new Error(`An outbox idempotency key must be 1 to ${KEY_MAX} characters; got ${key.length}.`);
    if (!this.connectors.sink(entry.connector, entry.operation)) {
      throw new Error(`No connector "${entry.connector}" with a sink "${entry.operation}" is registered, so the write could not be queued.`);
    }
    const now = this.now();
    return this.store.add(
      {
        connector: entry.connector,
        operation: entry.operation,
        idempotencyKey: key,
        projectId: entry.projectId ?? null,
        payload: entry.payload,
        maxAttempts: Math.max(1, entry.maxAttempts ?? this.policy.maxAttempts),
        nextAttemptAt: entry.notBefore ?? now,
      },
      now,
    );
  }

  find(connector: string, idempotencyKey: string): Promise<OutboxEntry | undefined> {
    return this.store.find(connector, idempotencyKey);
  }

  /** Delivers the entries that are due, one after another, and reports each. */
  async deliverDue(limit = 20): Promise<DeliveryReport[]> {
    const now = this.now();
    const claimed = await this.store.claim(now, new Date(now.getTime() + this.timeoutMs * 2), limit);
    const reports: DeliveryReport[] = [];
    for (const entry of claimed) reports.push(await this.deliver(entry));
    return reports;
  }

  private async deliver(entry: OutboxEntry): Promise<DeliveryReport> {
    const outcome = await this.attempt(entry);
    const recorded = await this.store.finish(entry.id, entry.attempts, outcome, this.now());
    return {
      id: entry.id,
      connector: entry.connector,
      operation: entry.operation,
      idempotencyKey: entry.idempotencyKey,
      attempt: entry.attempts,
      outcome: outcome.status,
      recorded,
      ...(outcome.status === 'delivered' ? {} : { error: outcome.error }),
    };
  }

  private async attempt(entry: OutboxEntry): Promise<DeliveryOutcome> {
    const sink = this.connectors.sink(entry.connector, entry.operation);
    if (!sink) return { status: 'dead', error: `No connector "${entry.connector}" with a sink "${entry.operation}" is registered here, so the entry cannot be delivered.` };

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Settle first, so a sink that stops when told to does not count as delivered.
        reject(new Error(`The delivery took longer than ${wait(this.timeoutMs)}.`));
        controller.abort();
      }, this.timeoutMs);
    });
    try {
      const ctx = await this.contextFor(entry);
      const result = await Promise.race([sink({ payload: entry.payload, idempotencyKey: entry.idempotencyKey, attempt: entry.attempts }, { ...ctx, signal: controller.signal }), timeout]);
      return { status: 'delivered', result: result && typeof result === 'object' ? result : null };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (err instanceof PermanentDeliveryError) return { status: 'dead', error };
      if (entry.attempts >= entry.maxAttempts) return { status: 'dead', error: `Gave up after ${entry.attempts} attempts. Last error: ${error}` };
      const wait = err instanceof RetryLaterError ? Math.max(err.retryAfterMs, 0) : retryDelay(entry.attempts, this.policy, this.random);
      return { status: 'pending', nextAttemptAt: new Date(this.now().getTime() + wait), error };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Delivers due entries every `intervalMs` until stopped. One round at a time; an error in a round is logged and the next round runs. */
  poll(intervalMs: number, onError: (err: unknown) => void = () => undefined): { stop(): Promise<void> } {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let current: Promise<void> = Promise.resolve();
    const round = () => {
      current = this.deliverDue()
        .then(() => undefined, onError)
        .finally(() => {
          if (!stopped) timer = setTimeout(round, intervalMs);
        });
    };
    round();
    return {
      stop: async () => {
        stopped = true;
        clearTimeout(timer);
        await current;
      },
    };
  }
}

/** Keeps entries in memory: for tests, and for tools that run once and need no lasting outbox. */
export class MemoryOutboxStore implements OutboxStore {
  readonly entries = new Map<string, OutboxEntry>();

  async add(e: Parameters<OutboxStore['add']>[0], now: Date): Promise<{ entry: OutboxEntry; created: boolean }> {
    const existing = await this.find(e.connector, e.idempotencyKey);
    if (existing) return { entry: { ...existing }, created: false };
    const entry: OutboxEntry = {
      id: randomUUID(),
      ...e,
      status: 'pending',
      attempts: 0,
      lockedUntil: null,
      lastError: null,
      result: null,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
    };
    this.entries.set(entry.id, entry);
    return { entry: { ...entry }, created: true };
  }

  async find(connector: string, idempotencyKey: string): Promise<OutboxEntry | undefined> {
    for (const e of this.entries.values()) if (e.connector === connector && e.idempotencyKey === idempotencyKey) return { ...e };
    return undefined;
  }

  async claim(now: Date, leaseUntil: Date, limit: number): Promise<OutboxEntry[]> {
    const due = [...this.entries.values()]
      .filter((e) => (e.status === 'pending' && e.nextAttemptAt <= now) || (e.status === 'delivering' && e.lockedUntil !== null && e.lockedUntil <= now))
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
      .slice(0, limit);
    for (const e of due) {
      e.status = 'delivering';
      e.lockedUntil = leaseUntil;
      e.attempts += 1;
      e.updatedAt = now;
    }
    return due.map((e) => ({ ...e }));
  }

  async finish(id: string, attempt: number, outcome: DeliveryOutcome, now: Date): Promise<boolean> {
    const e = this.entries.get(id);
    if (!e || e.status !== 'delivering' || e.attempts !== attempt) return false;
    applyOutcome(e, outcome, now);
    return true;
  }
}

function applyOutcome(e: OutboxEntry, outcome: DeliveryOutcome, now: Date): void {
  e.status = outcome.status;
  e.lockedUntil = null;
  e.updatedAt = now;
  if (outcome.status === 'delivered') {
    e.result = outcome.result;
    e.lastError = null;
    e.deliveredAt = now;
  } else {
    e.lastError = outcome.error;
    if (outcome.status === 'pending') e.nextAttemptAt = outcome.nextAttemptAt;
  }
}
