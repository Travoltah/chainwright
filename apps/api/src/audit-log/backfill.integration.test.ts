/**
 * Migration 0027 chains the audit entries written before it (build plan 23.4, ADR 0071), so an existing installation
 * can check its whole log. Real Postgres; skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { createDatabase, migrateToLatest, type Db } from '../db/database.js';
import { migrationProvider } from '../db/types.js';
import { pgServer, pgSkip } from '../test-support.js';
import { GENESIS, verifyChain } from './chain.js';

describe('chaining an existing audit log (integration)', { skip: pgSkip }, () => {
  const name = `cw_api_test_${randomBytes(4).toString('hex')}`;
  let admin: Db;
  let db: Db;

  before(async () => {
    admin = createDatabase(pgServer);
    await sql`create database ${sql.id(name)}`.execute(admin);
    db = createDatabase({ ...pgServer, database: name });
  });

  after(async () => {
    await db?.destroy();
    await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin);
    await admin?.destroy();
  });

  it('chains the entries already there, in order, then the new ones after them', async () => {
    const { error } = await new Migrator({ db, provider: migrationProvider }).migrateTo('0026_groups');
    assert.equal(error, undefined);
    for (let i = 0; i < 5; i++) {
      await sql`insert into audit_log (actor, action, target_type, target_id, details) values ('bootstrap', 'token.create', 'token', ${String(i)}, ${JSON.stringify({ name: `t${i}`, note: 'ünïcode "quoted"' })}::jsonb)`.execute(db);
    }
    await migrateToLatest(db);
    const rows = await db.selectFrom('audit_log').select(['id', 'prev_hash', 'hash']).orderBy('id').execute();
    assert.equal(rows[0]?.prev_hash, GENESIS);
    assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.hash)));
    const chained = await verifyChain(db);
    assert.equal(chained.ok, true, JSON.stringify(chained.problem));
    assert.equal(chained.entries, 5);
    assert.equal(chained.head?.hash, rows[4]?.hash);

    await db.insertInto('audit_log').values({ actor: 'bootstrap', action: 'token.revoke', target_type: 'token', target_id: '0', details: '{}' }).execute();
    const report = await verifyChain(db);
    assert.equal(report.ok, true);
    assert.equal(report.entries, 6);
  });
});
