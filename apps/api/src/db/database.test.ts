/**
 * Integration tests against a real Postgres. They run when CW_TEST_PG_HOST is set (CI sets it) and are
 * skipped otherwise. Each run creates its own empty database and drops it afterwards.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import { createApp } from '../app.js';
import { loadConfig, type ApiConfig } from '../config.js';
import { createDatabase, DatabaseStartupError, migrateToLatest, waitForDatabase, type Db } from './database.js';
import { MIGRATIONS } from '@chainwright/store';

const env = process.env;
const enabled = Boolean(env['CW_TEST_PG_HOST']);

const server: ApiConfig['db'] = {
  host: env['CW_TEST_PG_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_PG_PORT'] ?? 5432),
  user: env['CW_TEST_PG_USER'] ?? 'postgres',
  password: env['CW_TEST_PG_PASSWORD'] ?? '',
  database: env['CW_TEST_PG_DATABASE'] ?? 'postgres',
};

describe('API database (integration)', { skip: enabled ? false : 'set CW_TEST_PG_HOST to run' }, () => {
  const testDbName = `cw_api_test_${randomBytes(4).toString('hex')}`;
  const settings: ApiConfig['db'] = { ...server, database: testDbName };
  let admin: Db;
  let db: Db;

  before(async () => {
    admin = createDatabase(server);
    await sql`create database ${sql.id(testDbName)}`.execute(admin);
    db = createDatabase(settings);
  });

  after(async () => {
    await db?.destroy();
    await sql`drop database if exists ${sql.id(testDbName)} with (force)`.execute(admin);
    await admin.destroy();
  });

  it('applies every migration to an empty database, then nothing on the second run', async () => {
    await waitForDatabase(db, settings, { attempts: 1 });
    const first = await migrateToLatest(db);
    assert.deepEqual(first, Object.keys(MIGRATIONS));
    const second = await migrateToLatest(db);
    assert.deepEqual(second, []);
  });

  it('creates the tables the API owns', async () => {
    const rows = await sql<{ table_name: string }>`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_name not like 'kysely_%'
      order by table_name`.execute(db);
    assert.deepEqual(
      rows.rows.map((r) => r.table_name),
      ['api_tokens', 'audit_log', 'connector_outbox', 'data_sets', 'element_fingerprints', 'environments', 'flow_drafts', 'group_members', 'groups', 'heal_proposals', 'people', 'pool_leases', 'project_group_roles', 'project_roles', 'projects', 'run_flows', 'run_recordings', 'run_steps', 'run_triage', 'runs', 'schedules', 'screenshot_baselines', 'screenshot_reviews'],
    );
  });

  it('round-trips a project, environment, run, step and audit entry with defaults', async () => {
    const project = await db
      .insertInto('projects')
      .values({ slug: 'payments', name: 'Payments', flows_path: 'examples/flows' })
      .returningAll()
      .executeTakeFirstOrThrow();
    assert.match(project.id, /^[0-9a-f-]{36}$/);
    assert.ok(project.created_at instanceof Date);

    const environment = await db
      .insertInto('environments')
      .values({ project_id: project.id, name: 'staging', config: JSON.stringify({ env: { baseUrl: 'https://x' } }), secret_names: ['pin'] })
      .returningAll()
      .executeTakeFirstOrThrow();
    assert.deepEqual(environment.config, { env: { baseUrl: 'https://x' } });
    assert.deepEqual(environment.secret_names, ['pin']);

    const run = await db
      .insertInto('runs')
      .values({
        project_id: project.id,
        environment_id: environment.id,
        environment_name: 'staging',
        selection: JSON.stringify({ paths: ['payments/'] }),
        trigger: 'api',
        created_by: 'test',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    assert.equal(run.status, 'queued');

    await db
      .insertInto('run_steps')
      .values({
        run_id: run.id,
        position: 0,
        flow_id: 'cash-out',
        phase: 'steps',
        step_id: 'dial',
        channel: 'ussd',
        status: 'passed',
        attempts: 1,
        duration_ms: 120,
        outputs: JSON.stringify({}),
        evidence: JSON.stringify([]),
      })
      .execute();

    await db
      .insertInto('audit_log')
      .values({ actor: 'test', action: 'project.create', target_type: 'project', target_id: project.id, details: JSON.stringify({}) })
      .execute();

    // Deleting the environment keeps the run and its environment name.
    await db.deleteFrom('environments').where('id', '=', environment.id).execute();
    const kept = await db.selectFrom('runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
    assert.equal(kept.environment_id, null);
    assert.equal(kept.environment_name, 'staging');

    // Deleting the project removes its runs and steps, but not the audit log.
    await db.deleteFrom('projects').where('id', '=', project.id).execute();
    const steps = await db.selectFrom('run_steps').select('id').where('run_id', '=', run.id).execute();
    assert.equal(steps.length, 0);
    const audit = await db.selectFrom('audit_log').select('id').where('target_id', '=', project.id).execute();
    assert.equal(audit.length, 1);
  });

  it('rejects values the API must never store', async () => {
    await assert.rejects(
      db.insertInto('projects').values({ slug: 'Bad Slug', name: 'x', flows_path: 'x' }).execute(),
      /projects_slug_format/,
    );
    const p = await db.insertInto('projects').values({ slug: 'p2', name: 'x', flows_path: 'x' }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('environments').values({ project_id: p.id, name: 'dev', config: JSON.stringify({}) }).execute();
    await assert.rejects(
      db.insertInto('environments').values({ project_id: p.id, name: 'dev', config: JSON.stringify({}) }).execute(),
      /environments_project_name/,
    );
    await assert.rejects(
      sql`insert into runs (project_id, status, trigger, created_by) values (${p.id}, 'done', 'api', 't')`.execute(db),
      /runs_status_value/,
    );
  });

  it('reports a healthy database on GET /health', async () => {
    const config = loadConfig({
      CW_DB_HOST: settings.host,
      CW_DB_PORT: String(settings.port),
      CW_DB_USER: settings.user,
      CW_DB_PASSWORD: settings.password,
      CW_DB_NAME: settings.database,
    });
    const app = await createApp(config, { db, logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const { port } = app.getHttpServer().address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'ok', service: 'chainwright-api', database: 'ok' });
    } finally {
      await app.close();
    }
  });

  it('explains a database it cannot reach, without the password', async () => {
    const wrong = { ...settings, port: 1 };
    const unreachable = createDatabase(wrong);
    try {
      await assert.rejects(waitForDatabase(unreachable, wrong, { attempts: 2, delayMs: 10 }), (err: unknown) => {
        assert.ok(err instanceof DatabaseStartupError);
        assert.match(err.message, /cannot reach its database at .*:1\//);
        assert.match(err.message, /CW_DB_HOST/);
        if (wrong.password) assert.ok(!err.message.includes(wrong.password));
        return true;
      });
    } finally {
      await unreachable.destroy();
    }
  });
});
