/**
 * Checking the audit log's hash chain (build plan 23.4, ADR 0071). The database chains each entry as it is written
 * (migration 0027); this walks the chain in id order and recomputes every hash with the same SQL function.
 */
import { sql } from 'kysely';
import type { Db } from '../db/database.js';

/** The prev_hash of the first entry. */
export const GENESIS = '0'.repeat(64);
const PAGE = 2000;

export interface ChainProblem {
  /** The first entry that does not fit the chain. */
  id: string;
  kind: 'changed' | 'removed_or_reordered' | 'checkpoint';
  message: string;
}

export interface ChainReport {
  ok: boolean;
  /** Entries checked. */
  entries: number;
  /** The last entry: record its id and hash somewhere else, and check against them later with a checkpoint. */
  head: { id: string; at: string; hash: string } | null;
  problem: ChainProblem | null;
}

/** `<id>:<hash>`, as a verify report's head gives them. */
export function parseCheckpoint(raw: string): { id: string; hash: string } | undefined {
  const match = /^(\d{1,19}):([0-9a-f]{64})$/.exec(raw.trim());
  return match ? { id: match[1] ?? '', hash: match[2] ?? '' } : undefined;
}

/** Walks the whole chain and reports the first entry that does not fit, if any. */
export async function verifyChain(db: Db, checkpoint?: { id: string; hash: string }): Promise<ChainReport> {
  let prev = GENESIS;
  let entries = 0;
  let after = '0';
  let head: ChainReport['head'] = null;
  let problem: ChainProblem | null = null;
  let checkpointSeen = false;
  for (;;) {
    const rows = await db
      .selectFrom('audit_log')
      .select(['id', 'at', 'hash', 'prev_hash'])
      .select(sql<string>`audit_log_hash(prev_hash, id, at, actor, action, target_type, target_id, details)`.as('expected'))
      .where('id', '>', after)
      .orderBy('id')
      .limit(PAGE)
      .execute();
    for (const row of rows) {
      entries++;
      if (row.prev_hash !== prev) {
        problem = {
          id: row.id,
          kind: 'removed_or_reordered',
          message:
            entries === 1
              ? `Entry ${row.id} is the first in the log but does not start the chain: entries before it were removed.`
              : `Entry ${row.id} does not follow the entry before it: entries between them were removed, or this one was put in later.`,
        };
      } else if (row.hash !== row.expected) {
        problem = { id: row.id, kind: 'changed', message: `Entry ${row.id} was changed after it was written: its content no longer matches its hash.` };
      }
      if (checkpoint && row.id === checkpoint.id) {
        checkpointSeen = true;
        if (!problem && row.hash !== checkpoint.hash) {
          problem = {
            id: row.id,
            kind: 'checkpoint',
            message: `Entry ${row.id} has a different hash from the one you recorded: the log was rewritten from there or earlier.`,
          };
        }
      }
      if (problem) break;
      prev = row.hash;
      head = { id: row.id, at: row.at.toISOString(), hash: row.hash };
    }
    if (problem || rows.length < PAGE) break;
    after = rows[rows.length - 1]?.id ?? after;
  }
  if (!problem && checkpoint && !checkpointSeen) {
    problem = {
      id: checkpoint.id,
      kind: 'checkpoint',
      message: `Entry ${checkpoint.id}, which you recorded, is no longer in the log: entries were removed from the end or the log was replaced.`,
    };
  }
  return { ok: problem === null, entries, head, problem };
}
