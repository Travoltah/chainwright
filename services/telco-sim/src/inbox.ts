/**
 * Telco Sim's inbox: every SMS the system under test sent, kept in memory (the latest `max`), and the joining of
 * long messages that arrive in parts.
 */
import { randomBytes } from 'node:crypto';
import type { PartInfo } from './text.js';

export type Via = 'smpp' | 'http';

export interface SmsMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  /** When the message (its last part, for a long one) arrived, as an ISO time. */
  receivedAt: string;
  via: Via;
}

export interface NewMessage {
  from: string;
  to: string;
  text: string;
  via: Via;
  /** The id to keep; a new one is made when it is missing. */
  id?: string;
}

export interface InboxQuery {
  /** Only messages to this number (a leading + and spaces are ignored). */
  to?: string;
  /** Only messages that arrived at or after this time, in milliseconds on Telco Sim's clock. */
  since?: number;
  /** At most this many, newest first. */
  limit?: number;
}

/** A message id: ten hex characters, so ids from before a restart are not given out again. */
export function newMessageId(): string {
  return randomBytes(5).toString('hex');
}

/** A phone number as the inbox compares it: no spaces, dashes or leading +. */
export function sameNumber(n: string): string {
  return n.replace(/[\s-]/g, '').replace(/^\+/, '');
}

interface Stored {
  message: SmsMessage;
  at: number;
  to: string;
}

export class Inbox {
  private readonly stored: Stored[] = [];

  constructor(
    readonly max = 10_000,
    private readonly clock: () => number = Date.now,
  ) {}

  get size(): number {
    return this.stored.length;
  }

  now(): number {
    return this.clock();
  }

  add(m: NewMessage): SmsMessage {
    const at = this.clock();
    const message: SmsMessage = { id: m.id ?? newMessageId(), from: m.from, to: m.to, text: m.text, receivedAt: new Date(at).toISOString(), via: m.via };
    this.stored.push({ message, at, to: sameNumber(m.to) });
    if (this.stored.length > this.max) this.stored.splice(0, this.stored.length - this.max);
    return message;
  }

  /** Messages that match, newest first. */
  list(q: InboxQuery = {}): SmsMessage[] {
    const to = q.to === undefined ? undefined : sameNumber(q.to);
    const limit = q.limit ?? 50;
    const out: SmsMessage[] = [];
    for (let i = this.stored.length - 1; i >= 0 && out.length < limit; i--) {
      const s = this.stored[i];
      if (!s) continue;
      if (q.since !== undefined && s.at < q.since) continue;
      if (to !== undefined && s.to !== to) continue;
      out.push(s.message);
    }
    return out;
  }
}

interface Pending {
  parts: (string | undefined)[];
  received: number;
  startedAt: number;
}

/**
 * Joins the parts of long messages. Parts are matched by sender, recipient, reference and part count; a message
 * whose parts do not all arrive within `maxAgeMs` is dropped.
 */
export class PartJoiner {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly maxAgeMs = 10 * 60_000,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Adds one part. Returns the whole text when this was the last part missing, otherwise undefined. */
  add(from: string, to: string, part: PartInfo, text: string): string | undefined {
    const now = this.clock();
    for (const [key, p] of this.pending) if (now - p.startedAt > this.maxAgeMs) this.pending.delete(key);
    if (part.total <= 1) return text;
    if (part.seq < 1 || part.seq > part.total) return undefined;
    const key = `${from}|${sameNumber(to)}|${part.ref}|${part.total}`;
    let p = this.pending.get(key);
    if (!p) {
      p = { parts: new Array<string | undefined>(part.total).fill(undefined), received: 0, startedAt: now };
      this.pending.set(key, p);
    }
    if (p.parts[part.seq - 1] === undefined) p.received++;
    p.parts[part.seq - 1] = text;
    if (p.received < part.total) return undefined;
    this.pending.delete(key);
    return p.parts.join('');
  }

  get waiting(): number {
    return this.pending.size;
  }
}
