import { sql, type Kysely } from 'kysely';

/**
 * A tamper-evident audit log (build plan 23.4, ADR 0071). Each entry carries the hash of the one before it and its own
 * hash over that and its content, computed by the database as the entry is written, so every writer is covered:
 *
 *   hash = sha256_hex(prev_hash || jsonb_build_array(id, at as UTC text, actor, action, target_type, target_id, details)::text)
 *
 * The first entry's prev_hash is 64 zeros. Entries are numbered in the order they join the chain (under a lock), so
 * the chain runs in id order. Updates, deletes and truncation are refused.
 */
export const GENESIS = '0'.repeat(64);

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table audit_log add column prev_hash text, add column hash text`.execute(db);
  await sql`
    create function audit_log_canonical(id bigint, at timestamptz, actor text, action text, target_type text, target_id text, details jsonb)
    returns text language sql immutable as $$
      select jsonb_build_array(id, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), actor, action, target_type, target_id, details)::text
    $$`.execute(db);
  await sql`
    create function audit_log_hash(prev_hash text, id bigint, at timestamptz, actor text, action text, target_type text, target_id text, details jsonb)
    returns text language sql immutable as $$
      select encode(sha256(convert_to(prev_hash || audit_log_canonical(id, at, actor, action, target_type, target_id, details), 'UTF8')), 'hex')
    $$`.execute(db);

  // Chain the entries already written, in id order.
  await sql`
    do $$
    declare
      prev text := ${sql.lit(GENESIS)};
      r record;
    begin
      for r in select * from audit_log order by id loop
        update audit_log set prev_hash = prev, hash = audit_log_hash(prev, r.id, r.at, r.actor, r.action, r.target_type, r.target_id, r.details) where id = r.id
          returning hash into prev;
      end loop;
    end $$`.execute(db);
  await sql`alter table audit_log alter column prev_hash set not null, alter column hash set not null`.execute(db);

  // One writer at a time joins the chain; the lock is held until its transaction ends, so the entry before it is
  // committed. Renumbering under the lock keeps ids in chain order.
  await sql`
    create function audit_log_chain() returns trigger language plpgsql as $$
    declare
      prev text;
    begin
      perform pg_advisory_xact_lock(7235981102);
      new.id := nextval(pg_get_serial_sequence('audit_log', 'id'));
      select hash into prev from audit_log order by id desc limit 1;
      new.prev_hash := coalesce(prev, ${sql.lit(GENESIS)});
      new.hash := audit_log_hash(new.prev_hash, new.id, new.at, new.actor, new.action, new.target_type, new.target_id, new.details);
      return new;
    end $$`.execute(db);
  await sql`create trigger audit_log_chain before insert on audit_log for each row execute function audit_log_chain()`.execute(db);

  await sql`
    create function audit_log_refuse_change() returns trigger language plpgsql as $$
    begin
      raise exception 'The audit log cannot be changed or deleted: each entry is chained to the one before it (ADR 0071). Export it with GET /v1/audit/export instead.';
    end $$`.execute(db);
  await sql`create trigger audit_log_no_change before update or delete on audit_log for each row execute function audit_log_refuse_change()`.execute(db);
  await sql`create trigger audit_log_no_truncate before truncate on audit_log for each statement execute function audit_log_refuse_change()`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger if exists audit_log_no_truncate on audit_log`.execute(db);
  await sql`drop trigger if exists audit_log_no_change on audit_log`.execute(db);
  await sql`drop trigger if exists audit_log_chain on audit_log`.execute(db);
  await sql`drop function if exists audit_log_refuse_change()`.execute(db);
  await sql`drop function if exists audit_log_chain()`.execute(db);
  await sql`alter table audit_log drop column if exists prev_hash, drop column if exists hash`.execute(db);
  await sql`drop function if exists audit_log_hash(text, bigint, timestamptz, text, text, text, text, jsonb)`.execute(db);
  await sql`drop function if exists audit_log_canonical(bigint, timestamptz, text, text, text, text, jsonb)`.execute(db);
}
