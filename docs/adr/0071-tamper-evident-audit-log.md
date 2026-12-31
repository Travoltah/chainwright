# 0071: The audit log is a hash chain the database keeps, checked and exported through the API

- Status: Accepted
- Date: 2026-12-31

## Context

Every change in Chainwright is written to `audit_log` in the same transaction as the change (ADR 0016). Auditors need
to trust that nobody quietly edited or removed entries afterwards, including someone with access to the database, and
need the log outside Chainwright. Build plan 23.4 makes the log tamper-evident and exportable.

## Decision

- **Each entry is chained to the one before it.** Migration `0027_audit_chain` adds `prev_hash` and `hash`:
  `hash = sha256(prev_hash || jsonb_build_array(id, at, actor, action, target_type, target_id, details)::text)`, hex,
  with `at` as UTC text to the microsecond and `details` in jsonb's own normalised text. The first entry's
  `prev_hash` is 64 zeros. The migration chains the entries already there, in id order.
- **The database computes the chain**, in a `BEFORE INSERT` trigger, so every writer is covered without code changes.
  The trigger takes a transaction-level advisory lock, so one writer at a time joins the chain and the entry before it
  is committed, and it renumbers the entry under that lock so ids follow chain order. Audit writes from different
  transactions therefore wait for each other until commit; they are small and come last in their transactions.
- **Changes are refused.** Triggers refuse `UPDATE`, `DELETE` and `TRUNCATE` on `audit_log` with a plain message. A
  database owner can still switch triggers off; that is what the chain is for.
- **`GET /v1/audit/verify`** recomputes every hash with the same SQL function, walking the chain in id order, and
  reports the first entry that was changed (its content no longer matches its hash), or removed or put in later (it
  does not follow the entry before it). It answers with the head (the last entry's id and hash).
- **Checkpoints catch a rewrite.** Someone who rewrites the whole chain from some entry on, or cuts entries off the
  end, leaves a chain that fits by itself. Recording the head somewhere else (a ticket, a log store) and passing it
  later as `checkpoint=<id>:<hash>` catches both: that entry must still be there with that hash.
- **`GET /v1/audit/export`** streams every entry with its hashes, oldest first, as JSON Lines or CSV, optionally
  between two times, with `at` to the microsecond as hashed.
- **Who:** the new action `audit.read` (Admin), and only for callers with access to every project, because the log
  covers every project. A project-limited token is refused.

## Consequences

- Changing or removing a stored entry shows in the next check, as the integration test proves with triggers off.
- Audit writes are serialised. At Chainwright's write rates this costs nothing noticeable; a very busy installation
  would see transactions that write audit entries wait for each other's commits.
- Verifying an export outside Chainwright needs the same canonical text, which depends on Postgres's jsonb output;
  the check is therefore done by the API, and exports are for keeping and reading.
- Reading the audit log through the API is not itself audited.
