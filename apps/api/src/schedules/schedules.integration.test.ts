/**
 * Schedules (build plan slice 2.8): POST /v1/projects/:projectId/schedules creates a Temporal schedule, and when
 * it fires the orchestrator stores and runs a fresh run. Needs Postgres (CW_TEST_PG_HOST); the Temporal tests also
 * need CW_TEST_TEMPORAL=1.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ScheduleNotFoundError } from '@temporalio/client';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail } from '../runs/runs.controller.js';
import type { ScheduleView } from './schedules.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

interface ErrorBody {
  error: { code: string; message: string; details?: { issues?: { field: string; message: string }[] } };
}

const flow = (id: string, tag: string): string =>
  `flow: ${id}\nid: ${id}\ntags: [${tag}]\nsteps:\n  - id: ping\n    channel: api\n    request: { url: "\${env.baseUrl}/ping" }\n    assert: { status: 200 }\n`;

async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cw-api-schedules-'));
  await mkdir(join(root, 'flows'));
  await writeFile(join(root, 'flows', 'smoke.flow.yaml'), flow('t.smoke', 'smoke'));
  await writeFile(join(root, 'flows', 'slow.flow.yaml'), flow('t.slow', 'slow'));
  return root;
}

describe('schedules without Temporal (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let root: string;

  before(async () => {
    root = await folder();
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'flows' } });
  });

  after(async () => {
    await api?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('says schedules need the Temporal executor, and lists none', async () => {
    const res = await api.call('POST', '/v1/projects/team/schedules', { token: OWNER, body: { name: 'nightly', cron: '0 6 * * *' } });
    assert.equal(res.status, 409);
    assert.equal((res.body as ErrorBody).error.code, 'schedules_need_temporal');
    assert.match((res.body as ErrorBody).error.message, /Set CW_RUN_EXECUTOR=temporal/);
    assert.deepEqual((await api.call('GET', '/v1/projects/team/schedules', { token: OWNER })).body, { schedules: [] });
  });
});

const temporalSkip = pgSkip || (RUN_MODES.includes('temporal') ? false : 'set CW_TEST_TEMPORAL=1 to run');

describe('schedules (integration, temporal)', { skip: temporalSkip }, () => {
  let api: TestApi;
  let root: string;
  let server: Server;
  let runner = '';

  const temporal = () => {
    assert.ok(api.temporal);
    return api.temporal;
  };

  /** Reads the schedule until its last run has finished. */
  async function lastFinishedRun(name: string, previous?: string): Promise<ScheduleView['lastRun']> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const view = (await api.call('GET', `/v1/projects/team/schedules/${name}`, { token: OWNER })).body as ScheduleView;
      const last = view.lastRun;
      if (last && last.id !== previous && last.status !== 'queued' && last.status !== 'running') return last;
      if (Date.now() > deadline) assert.fail(`schedule ${name} started no finished run within 60 s: ${JSON.stringify(view)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  before(async () => {
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    root = await folder();
    api = await startTestApi({ executor: 'temporal', bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
    const token = await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'ci', role: 'runner', project: 'team' } });
    runner = (token.body as { token: string }).token;
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('refuses a schedule that could not run, saying what to fix', async () => {
    const create = (body: Record<string, unknown>) => api.call('POST', '/v1/projects/team/schedules', { token: OWNER, body: { name: 'x', cron: '0 6 * * *', ...body } });

    const badCron = await create({ cron: '0 25 * * *' });
    assert.equal(badCron.status, 400);
    assert.match((badCron.body as ErrorBody).error.message, /cron: The hour field .* runs at 06:00 on weekdays\.$/);
    assert.match(JSON.stringify((badCron.body as ErrorBody).error.details), /The hour field of \\"0 25 \* \* \*\\" is wrong: 25 is outside 0-23/);

    const badZone = await create({ timezone: 'Mars/Olympus' });
    assert.equal(badZone.status, 400);
    assert.match(JSON.stringify((badZone.body as ErrorBody).error.details), /not a time zone this server knows/);

    const noEnv = await create({ environment: 'prod' });
    assert.equal(noEnv.status, 404);
    assert.equal((noEnv.body as ErrorBody).error.code, 'environment_not_found');

    const noMatch = await create({ tags: ['nothing'] });
    assert.equal(noMatch.status, 400);
    assert.equal((noMatch.body as ErrorBody).error.code, 'no_flows_match');

    const noPath = await create({ paths: ['missing'] });
    assert.equal(noPath.status, 400);
    assert.equal((noPath.body as ErrorBody).error.code, 'path_not_found');

    const runnerCreates = await api.call('POST', '/v1/projects/team/schedules', { token: runner, body: { name: 'x', cron: '0 6 * * *' } });
    assert.equal(runnerCreates.status, 403);

    assert.deepEqual((await api.call('GET', '/v1/projects/team/schedules', { token: OWNER })).body, { schedules: [] });
  });

  it('creates a Temporal schedule that fires on the cron expression in its time zone', async () => {
    const res = await api.call('POST', '/v1/projects/team/schedules', {
      token: OWNER,
      body: { name: 'nightly', cron: '0 6 * * *', timezone: 'Africa/Nairobi', environment: 'local', tags: ['smoke'], heal: 'use' },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const view = res.body as ScheduleView;
    assert.equal(view.name, 'nightly');
    assert.equal(view.environment, 'local');
    assert.deepEqual(view.selection, { paths: ['.'], tags: ['smoke'], excludeTags: [], failFast: false, parallelFlows: 1, heal: 'use' });
    assert.equal(view.paused, false);
    assert.equal(view.lastRun, null);
    // 06:00 in Nairobi (UTC+3, no daylight saving) is 03:00 UTC, once a day.
    assert.ok(view.nextRuns && view.nextRuns.length > 0);
    for (const next of view.nextRuns) {
      const at = new Date(next);
      assert.equal(`${at.getUTCHours()}:${at.getUTCMinutes()}`, '3:0', next);
      assert.ok(at.getTime() > Date.now());
    }

    const described = await temporal().schedule.getHandle(view.id).describe();
    assert.equal(described.action.type, 'startWorkflow');
    assert.equal(described.action.workflowType, 'scheduledRun');
    assert.deepEqual(described.action.args, [{ scheduleId: view.id }]);
    assert.equal(described.policies.overlap, 'SKIP');
    assert.equal(described.state.paused, false);

    const again = await api.call('POST', '/v1/projects/team/schedules', { token: OWNER, body: { name: 'nightly', cron: '0 7 * * *' } });
    assert.equal(again.status, 409);
    assert.equal((again.body as ErrorBody).error.code, 'schedule_exists');
  });

  it('starts a run when the schedule fires, from the flows and environment as they are then', async () => {
    const trigger = await api.call('POST', '/v1/projects/team/schedules/nightly/trigger', { token: runner });
    assert.equal(trigger.status, 202, JSON.stringify(trigger.body));
    const last = await lastFinishedRun('nightly');
    assert.ok(last);
    assert.equal(last.status, 'passed');

    const run = (await api.call('GET', `/v1/runs/${last.id}`, { token: OWNER })).body as RunDetail;
    const schedule = (await api.call('GET', '/v1/projects/team/schedules/nightly', { token: OWNER })).body as ScheduleView;
    assert.equal(run.trigger, 'schedule');
    assert.equal(run.scheduleId, schedule.id);
    assert.equal(run.createdBy, 'schedule:nightly');
    assert.equal(run.environment, 'local');
    assert.equal(run.selection.heal, 'use', 'the run has the schedule\'s heal option (12.3e)');
    assert.deepEqual(run.steps.map((s) => `${s.flowId}:${s.stepId}:${s.status}`), ['t.smoke:ping:passed']);

    const listed = (await api.call('GET', '/v1/projects/team/runs', { token: OWNER })).body as { runs: { id: string; trigger: string }[] };
    assert.deepEqual(listed.runs.map((r) => `${r.id}:${r.trigger}`), [`${run.id}:schedule`]);

    const audit = await api.db.selectFrom('audit_log').select(['action', 'actor']).where('target_type', '=', 'schedule').orderBy('at').execute();
    assert.deepEqual(audit.map((a) => a.action), ['schedule.create', 'schedule.trigger']);
  });

  it('pauses, resumes and changes a schedule in Temporal too', async () => {
    const paused = await api.call('PATCH', '/v1/projects/team/schedules/nightly', { token: OWNER, body: { paused: true } });
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal((paused.body as ScheduleView).paused, true);
    const id = (paused.body as ScheduleView).id;
    assert.equal((await temporal().schedule.getHandle(id).describe()).state.paused, true);

    const changed = await api.call('PATCH', `/v1/projects/team/schedules/${id}`, {
      token: OWNER,
      body: { paused: false, cron: '30 22 * * 1-5', timezone: 'UTC', environment: null, paths: ['slow.flow.yaml'], tags: [], heal: null },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const view = changed.body as ScheduleView;
    assert.equal(view.cron, '30 22 * * 1-5');
    assert.equal(view.environment, null);
    assert.deepEqual(view.selection.paths, ['slow.flow.yaml']);
    assert.equal(view.selection.heal, null, 'null clears the heal option');
    assert.equal((await temporal().schedule.getHandle(id).describe()).state.paused, false);
    for (const next of view.nextRuns ?? []) {
      const at = new Date(next);
      assert.equal(`${at.getUTCHours()}:${at.getUTCMinutes()}`, '22:30');
      assert.ok(at.getUTCDay() >= 1 && at.getUTCDay() <= 5, next);
    }

    const empty = await api.call('PATCH', '/v1/projects/team/schedules/nightly', { token: OWNER, body: {} });
    assert.equal(empty.status, 400);
    assert.match(JSON.stringify(empty.body), /Send at least one field to change/);

    // Put back what the next test runs.
    await api.call('PATCH', '/v1/projects/team/schedules/nightly', { token: OWNER, body: { environment: 'local', paths: null, tags: ['smoke'] } });
  });

  it('stores a failed start as a run in error when its environment was deleted', async () => {
    const before = ((await api.call('GET', '/v1/projects/team/schedules/nightly', { token: OWNER })).body as ScheduleView).lastRun?.id;
    await api.call('PUT', '/v1/projects/team/environments/gone', { token: OWNER, body: { env: { baseUrl: 'http://127.0.0.1:1' } } });
    await api.call('PATCH', '/v1/projects/team/schedules/nightly', { token: OWNER, body: { environment: 'gone' } });
    await api.call('DELETE', '/v1/projects/team/environments/gone', { token: OWNER });

    await api.call('POST', '/v1/projects/team/schedules/nightly/trigger', { token: OWNER });
    const last = await lastFinishedRun('nightly', before);
    assert.equal(last?.status, 'error');
    const run = (await api.call('GET', `/v1/runs/${last?.id}`, { token: OWNER })).body as RunDetail;
    assert.match(run.message ?? '', /Schedule "nightly" could not start this run: Environment "gone" no longer exists/);
  });

  it('deletes a schedule from Temporal and keeps its runs', async () => {
    const id = ((await api.call('GET', '/v1/projects/team/schedules/nightly', { token: OWNER })).body as ScheduleView).id;
    const res = await api.call('DELETE', '/v1/projects/team/schedules/nightly', { token: OWNER });
    assert.equal(res.status, 204);
    await assert.rejects(temporal().schedule.getHandle(id).describe(), ScheduleNotFoundError);
    const missing = await api.call('GET', '/v1/projects/team/schedules/nightly', { token: OWNER });
    assert.equal(missing.status, 404);
    assert.equal((missing.body as ErrorBody).error.code, 'schedule_not_found');

    const runs = await api.db.selectFrom('runs').select(['trigger', 'schedule_id']).execute();
    assert.equal(runs.length, 2);
    assert.ok(runs.every((r) => r.trigger === 'schedule' && r.schedule_id === null));
  });

  it("deletes a project's Temporal schedules with the project", async () => {
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'short-lived', name: 'Short lived', flowsPath: 'flows' } });
    const created = await api.call('POST', '/v1/projects/short-lived/schedules', { token: OWNER, body: { name: 'hourly', cron: '0 * * * *' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = (created.body as ScheduleView).id;
    assert.equal((await api.call('DELETE', '/v1/projects/short-lived', { token: OWNER })).status, 204);
    await assert.rejects(temporal().schedule.getHandle(id).describe(), ScheduleNotFoundError);
  });
});
