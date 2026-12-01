/**
 * The outbox against a real Postgres: the same behaviour as the in-memory store, plus the database's own checks.
 * Runs when CW_TEST_PG_HOST is set (CI sets it); each run creates its own empty database and drops it afterwards.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import { createDatabase, migrateToLatest, type DatabaseSettings, type Db } from '@chainwright/store';
import { outboxStoreContract } from './outbox-contract.js';
import { PostgresOutboxStore } from './postgres-outbox.js';

const env = process.env;
const enabled = Boolean(env['CW_TEST_PG_HOST']);
const server: DatabaseSettings = {
  host: env['CW_TEST_PG_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_PG_PORT'] ?? 5432),
  user: env['CW_TEST_PG_USER'] ?? 'postgres',
  password: env['CW_TEST_PG_PASSWORD'] ?? '',
  database: env['CW_TEST_PG_DATABASE'] ?? 'postgres',
};

describe('outbox (Postgres)', { skip: enabled ? false : 'set CW_TEST_PG_HOST to run' }, () => {
  const name = `cw_outbox_test_${randomBytes(4).toString('hex')}`;
  let admin: Db;
  let db: Db;
  let projectId = '';

  before(async () => {
    admin = createDatabase(server);
    await sql`create database ${sql.id(name)}`.execute(admin);
    db = createDatabase({ ...server, database: name });
    await migrateToLatest(db, 'test');
    const p = await db.insertInto('projects').values({ slug: 'payments', name: 'Payments', flows_path: 'flows' }).returning('id').executeTakeFirstOrThrow();
    projectId = p.id;
  });

  after(async () => {
    await db?.destroy();
    await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin);
    await admin.destroy();
  });

  // Each test empties the table first so the contract's keys do not meet earlier ones.
  outboxStoreContract(
    async () => {
      await db.deleteFrom('connector_outbox').execute();
      return new PostgresOutboxStore(db);
    },
    { projectId: () => projectId },
  );

  it('removes a project\'s entries with the project, and refuses an unknown status', async () => {
    const store = new PostgresOutboxStore(db);
    const now = new Date();
    await store.add({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-cascade', projectId, payload: {}, maxAttempts: 3, nextAttemptAt: now }, now);
    await assert.rejects(sql`update connector_outbox set status = 'sent'`.execute(db), /connector_outbox_status_value/);
    await db.deleteFrom('projects').where('id', '=', projectId).execute();
    assert.equal(await store.find('jira', 'k-cascade'), undefined);
  });
});
