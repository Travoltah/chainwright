/**
 * Storing runs for schedules that fire (build plan slice 2.8). Needs Postgres (CW_TEST_PG_HOST); the workflow
 * that calls this is tested through the API in apps/api/src/schedules/schedules.integration.test.ts.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { commitFolder } from '@chainwright/runs';
import { failRun, NO_FLOWS_ROOT, startScheduledRun } from './scheduled.js';
import { createTestDb, pgServer, pgSkip, type TestDb } from './test-support.js';

const flow = (id: string, tags: string[]): string =>
  `flow: ${id}\nid: ${id}\ntags: [${tags.join(', ')}]\nsteps:\n  - id: only\n    channel: api\n    request: { url: "\${env.baseUrl}/fast" }\n`;

describe('starting scheduled runs', { skip: pgSkip }, () => {
  let t: TestDb;
  let root: string;
  let projectId: string;

  const schedule = async (name: string, fields: { environment?: string | null; selection?: Record<string, unknown> } = {}): Promise<string> => {
    const row = await t.db
      .insertInto('schedules')
      .values({
        project_id: projectId,
        name,
        cron: '0 6 * * *',
        environment_name: fields.environment ?? null,
        selection: JSON.stringify(fields.selection ?? { tags: ['smoke'], excludeTags: [], failFast: true }),
        created_by: 'test',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  };

  before(async () => {
    t = await createTestDb();
    root = await mkdtemp(join(tmpdir(), 'cw-scheduled-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'a.flow.yaml'), flow('t.a', ['smoke']));
    await writeFile(join(root, 'flows', 'b.flow.yaml'), flow('t.b', ['slow']));
    const project = await t.db.insertInto('projects').values({ slug: 'team', name: 'Team', flows_path: 'flows' }).returning('id').executeTakeFirstOrThrow();
    projectId = project.id;
    await t.db
      .insertInto('environments')
      .values({ project_id: projectId, name: 'staging', config: JSON.stringify({ env: { baseUrl: 'http://127.0.0.1:1' } }), secret_names: ['pin'] })
      .execute();
  });

  after(async () => {
    await t?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('stores a run from the schedule, the environment and the flows as they are now', async () => {
    const id = await schedule('nightly', { environment: 'staging' });
    const runId = randomUUID();
    const start = await startScheduledRun(t.db, root, { scheduleId: id, runId });
    assert.equal(start.status, 'ready');
    assert.ok(start.status === 'ready');
    assert.equal(start.run.runId, runId);
    assert.equal(start.run.name, 'smoke');
    assert.equal(start.run.failFast, true);
    assert.equal(start.run.groups.length, 1);

    const run = await t.db.selectFrom('runs').selectAll().where('id', '=', runId).executeTakeFirstOrThrow();
    assert.equal(run.status, 'queued');
    assert.equal(run.trigger, 'schedule');
    assert.equal(run.created_by, 'schedule:nightly');
    assert.equal(run.schedule_id, id);
    assert.equal(run.environment_name, 'staging');
    assert.deepEqual(run.environment_config, { env: { baseUrl: 'http://127.0.0.1:1' } });
    assert.deepEqual(run.secret_names, ['pin']);
    const { seed, ...chosen } = run.selection as Record<string, unknown>;
    assert.deepEqual(chosen, { paths: ['.'], tags: ['smoke'], excludeTags: [], row: null, failFast: true, parallelFlows: 1 });
    assert.match(String(seed), /^[0-9a-f]{16}$/, 'each scheduled run gets a new seed for generated values');
    const flows = await t.db.selectFrom('run_flows').select('file').where('run_id', '=', runId).execute();
    assert.deepEqual(flows.map((f) => f.file), ['a.flow.yaml']);

    // Called again with the same run id (Temporal retried the activity): the same run, one snapshot.
    const again = await startScheduledRun(t.db, root, { scheduleId: id, runId });
    assert.equal(again.status, 'ready');
    assert.equal((await t.db.selectFrom('runs').select('id').where('schedule_id', '=', id).execute()).length, 1);
    assert.equal((await t.db.selectFrom('run_flows').select('id').where('run_id', '=', runId).execute()).length, 1);
  });

  it("passes the schedule's parallelFlows to the workflow, and leaves it out when flows run one after another (ADR 0036)", async () => {
    const together = await schedule('together', { selection: { tags: [], excludeTags: [], failFast: false, parallelFlows: 4 } });
    const start = await startScheduledRun(t.db, root, { scheduleId: together, runId: randomUUID() });
    assert.ok(start.status === 'ready');
    assert.equal(start.run.groups.length, 2);
    assert.equal(start.run.parallelFlows, 2, 'never more than the flows');

    const apart = await schedule('apart', { selection: { tags: [], excludeTags: [], failFast: false } });
    const one = await startScheduledRun(t.db, root, { scheduleId: apart, runId: randomUUID() });
    assert.ok(one.status === 'ready');
    assert.equal('parallelFlows' in one.run, false);
  });

  it("reads a linked project's flows from the commit it was synced to, in CW_REPOS_DIR (ADR 0030)", async () => {
    const commit = 'a'.repeat(40);
    const linked = await t.db
      .insertInto('projects')
      .values({
        slug: 'linked',
        name: 'Linked',
        flows_path: 'unused',
        repo_provider: 'github',
        repo_owner: 'acme',
        repo_name: 'payments-tests',
        repo_branch: 'main',
        repo_path: 'tests',
        repo_installation_id: '1',
        repo_commit: commit,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const reposDir = join(root, 'repos');
    await mkdir(join(commitFolder(reposDir, linked.id, commit), 'tests'), { recursive: true });
    await writeFile(join(commitFolder(reposDir, linked.id, commit), 'tests', 'c.flow.yaml'), flow('t.c', ['smoke']));
    const sched = await t.db
      .insertInto('schedules')
      .values({ project_id: linked.id, name: 'git-nightly', cron: '0 6 * * *', selection: JSON.stringify({ tags: ['smoke'] }), created_by: 'test' })
      .returning('id')
      .executeTakeFirstOrThrow();

    const runId = randomUUID();
    // No CW_FLOWS_ROOT is needed for a linked project.
    const start = await startScheduledRun(t.db, undefined, { scheduleId: sched.id, runId }, reposDir);
    assert.equal(start.status, 'ready');
    const flows = await t.db.selectFrom('run_flows').select('file').where('run_id', '=', runId).execute();
    assert.deepEqual(flows.map((f) => f.file), ['c.flow.yaml']);

    const noDir = randomUUID();
    const refused = await startScheduledRun(t.db, root, { scheduleId: sched.id, runId: noDir });
    assert.equal(refused.status, 'not_run');
    const run = await t.db.selectFrom('runs').select(['status', 'message']).where('id', '=', noDir).executeTakeFirstOrThrow();
    assert.equal(run.status, 'error');
    assert.match(run.message ?? '', /takes its flows from acme\/payments-tests, but this service has no repositories folder\. Set CW_REPOS_DIR/);
  });

  it("reads a dataset from a database query with the schedule's environment and the worker's secrets (ADR 0035)", async () => {
    await mkdir(join(root, 'qflows'));
    await writeFile(
      join(root, 'qflows', 'q.flow.yaml'),
      [
        'flow: Q',
        'id: t.q',
        'data:',
        '  query: SELECT slug AS _label FROM projects WHERE slug LIKE :prefix ORDER BY slug',
        '  params: { prefix: "${env.prefix}" }',
        'steps:',
        '  - { id: only, channel: api, request: { url: "http://127.0.0.1:1/${data._label}" } }',
        '',
      ].join('\n'),
    );
    const project = await t.db.insertInto('projects').values({ slug: 'queries', name: 'Queries', flows_path: 'qflows' }).returning('id').executeTakeFirstOrThrow();
    const databases = { default: { host: pgServer.host, port: pgServer.port, database: t.settings.database, user: pgServer.user, passwordSecret: 'db_pw' } };
    await t.db
      .insertInto('environments')
      .values({ project_id: project.id, name: 'qa', config: JSON.stringify({ env: { prefix: 'q%' }, databases }), secret_names: ['db_pw'] })
      .execute();
    const row = await t.db
      .insertInto('schedules')
      .values({ project_id: project.id, name: 'q', cron: '0 6 * * *', environment_name: 'qa', selection: JSON.stringify({ failFast: false }), created_by: 'test' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const secrets = { resolve: async (names: string[]): Promise<Record<string, string>> => (names.includes('db_pw') ? { db_pw: pgServer.password } : {}), missingHint: () => 'hint' };

    const runId = randomUUID();
    const start = await startScheduledRun(t.db, root, { scheduleId: row.id, runId }, undefined, secrets);
    assert.ok(start.status === 'ready', JSON.stringify(start));
    assert.deepEqual(start.run.problems, []);
    assert.equal(start.run.groups[0]?.length, 1);
    const flows = await t.db.selectFrom('run_flows').select(['row_number', 'row_label']).where('run_id', '=', runId).execute();
    assert.deepEqual(flows.map((f) => [f.row_number, f.row_label]), [[1, 'queries']]);

    // Without the password the query cannot run: the flow is reported, not run.
    const without = await startScheduledRun(t.db, root, { scheduleId: row.id, runId: randomUUID() });
    assert.ok(without.status === 'ready');
    assert.deepEqual(without.run.groups, []);
    assert.match(without.run.problems[0]?.message ?? '', /The data query failed: .*needs the secret "db_pw"/);
  });

  it('stores a run in error, saying how to fix it, when the environment is gone', async () => {
    const id = await schedule('old-env', { environment: 'deleted' });
    const runId = randomUUID();
    const start = await startScheduledRun(t.db, root, { scheduleId: id, runId });
    assert.equal(start.status, 'not_run');
    const run = await t.db.selectFrom('runs').selectAll().where('id', '=', runId).executeTakeFirstOrThrow();
    assert.equal(run.status, 'error');
    assert.ok(run.finished_at);
    assert.match(run.message ?? '', /Schedule "old-env" could not start this run: Environment "deleted" no longer exists in project "team"/);
    assert.match(run.message ?? '', /PATCH \/v1\/projects\/team\/schedules\/old-env/);
  });

  it('stores a run in error when the selection matches nothing now', async () => {
    const id = await schedule('gone-tag', { selection: { tags: ['retired'], excludeTags: [], failFast: false } });
    const runId = randomUUID();
    await startScheduledRun(t.db, root, { scheduleId: id, runId });
    const run = await t.db.selectFrom('runs').selectAll().where('id', '=', runId).executeTakeFirstOrThrow();
    assert.equal(run.status, 'error');
    assert.match(run.message ?? '', /No flows match/);
  });

  it('stores a run in error when the worker has no flows folder', async () => {
    const id = await schedule('no-root');
    const runId = randomUUID();
    await startScheduledRun(t.db, undefined, { scheduleId: id, runId });
    const run = await t.db.selectFrom('runs').selectAll().where('id', '=', runId).executeTakeFirstOrThrow();
    assert.equal(run.status, 'error');
    assert.ok(run.message?.endsWith(NO_FLOWS_ROOT));
  });

  it('starts no run for a schedule that no longer exists', async () => {
    const runId = randomUUID();
    const start = await startScheduledRun(t.db, root, { scheduleId: randomUUID(), runId });
    assert.equal(start.status, 'not_run');
    assert.ok(start.status === 'not_run' && start.runId === undefined);
    assert.equal(await t.db.selectFrom('runs').select('id').where('id', '=', runId).executeTakeFirst(), undefined);
  });

  it('fails only runs that have not finished', async () => {
    const id = await schedule('to-fail');
    const runId = randomUUID();
    await startScheduledRun(t.db, root, { scheduleId: id, runId });
    await failRun(t.db, { runId, reason: 'first' });
    await failRun(t.db, { runId, reason: 'second' });
    const run = await t.db.selectFrom('runs').selectAll().where('id', '=', runId).executeTakeFirstOrThrow();
    assert.equal(run.status, 'error');
    assert.equal(run.message, 'first');
  });
});
