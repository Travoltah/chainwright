/**
 * Cancelling runs (build plan slice 2.6): POST /v1/runs/:runId/cancel stops the running step, skips the rest,
 * still runs cleanup, and ends the run `cancelled`, in both executor modes. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CANCELLED_MESSAGE } from '@chainwright/engine';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

interface ErrorBody {
  error: { code: string; message: string };
}

const flow = (id: string, steps: string, teardown = ''): string =>
  `flow: ${id}\nid: ${id}\nsteps:\n${steps}${teardown ? `teardown:\n${teardown}` : ''}`;
const step = (id: string, path: string, extra = ''): string =>
  `  - id: ${id}\n    channel: api\n    request: { method: POST, url: "\${env.baseUrl}${path}" }\n    assert: { status: 200 }\n${extra}`;

for (const mode of RUN_MODES) describe(`cancelling runs (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  const hits = new Map<string, number>();
  const waiters = new Map<string, () => void>();
  const held: ServerResponse[] = [];

  /** Resolves when the path has been requested. */
  const reached = (path: string): Promise<void> =>
    (hits.get(path) ?? 0) > 0 ? Promise.resolve() : new Promise((r) => waiters.set(path, r));

  before(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = req.url ?? '/';
      hits.set(path, (hits.get(path) ?? 0) + 1);
      waiters.get(path)?.();
      waiters.delete(path);
      req.resume();
      if (path === '/hang') {
        held.push(res);
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.statusCode = path === '/not-yet' ? 503 : 200;
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-cancel-'));
    await mkdir(join(root, 'flows'));
    await writeFile(
      join(root, 'flows', 'a-stuck.flow.yaml'),
      flow('t.stuck', step('first', '/fast') + step('stuck', '/hang', '    timeout: 2m\n') + step('after', '/fast'), step('tidy', '/cleanup')),
    );
    await writeFile(
      join(root, 'flows', 'c-waiting.flow.yaml'),
      flow('t.waiting', step('until_ready', '/not-yet', '    retry: { attempts: 5, delay: 10m }\n'), step('tidy', '/cleanup-wait')),
    );
    await writeFile(join(root, 'flows', 'b-later.flow.yaml'), flow('t.later', step('only', '/later')));

    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    for (const res of held) res.destroy();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  const finished = async (id: string): Promise<RunDetail> => {
    for (let i = 0; i < 300; i++) {
      const run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
      if (run.finishedAt !== null) return run;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`run ${id} did not finish`);
  };

  let cancelledId = '';

  it('stops the running step, skips the rest, still runs cleanup and ends the run cancelled', async () => {
    const started = await api.call('POST', '/v1/projects/team/runs', {
      token: OWNER,
      body: { paths: ['a-stuck.flow.yaml', 'b-later.flow.yaml'], environment: 'local' },
    });
    const id = (started.body as RunView).id;
    cancelledId = id;
    await reached('/hang');

    const res = await api.call('POST', `/v1/runs/${id}/cancel`, { token: OWNER });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal((res.body as RunView).id, id);

    const run = await finished(id);
    assert.equal(run.status, 'cancelled');
    assert.match(run.message ?? '', /cancelled.*cleanup steps ran/);
    assert.deepEqual(
      run.steps.map((s) => `${s.stepId}:${s.status}`),
      ['first:passed', 'stuck:error', 'after:skipped', 'tidy:passed'],
    );
    assert.equal(run.steps[1]?.message, CANCELLED_MESSAGE);
    assert.equal(hits.get('/cleanup'), 1, 'cleanup reached the system under test');
    assert.equal(hits.get('/later'), undefined, 'the next flow did not start');
    assert.deepEqual((run.summary as { notRun?: string[] } | null)?.notRun, ['b-later.flow.yaml']);
    assert.equal((await api.call('GET', `/v1/runs/${id}/junit`, { token: OWNER })).status, 200);

    const audit = await api.db.selectFrom('audit_log').select(['action', 'target_id']).where('action', '=', 'run.cancel').execute();
    assert.deepEqual(audit, [{ action: 'run.cancel', target_id: id }]);
  });

  it('cancels a step that is waiting 10 minutes to try again, and still runs cleanup', async () => {
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { paths: ['c-waiting.flow.yaml'], environment: 'local' } });
    const id = (started.body as RunView).id;
    await reached('/not-yet');
    // Give the first attempt time to be stored, so the step is in its wait.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await api.call('POST', `/v1/runs/${id}/cancel`, { token: OWNER })).status, 202);

    const run = await finished(id);
    assert.equal(run.status, 'cancelled');
    assert.deepEqual(
      run.steps.map((s) => `${s.stepId}:${s.status}:${s.attempts}`),
      ['until_ready:error:1', 'tidy:passed:1'],
    );
    assert.equal(hits.get('/not-yet'), 1);
    assert.equal(hits.get('/cleanup-wait'), 1);
  });

  it('refuses to cancel a finished run, and checks roles', async () => {
    const res = await api.call('POST', `/v1/runs/${cancelledId}/cancel`, { token: OWNER });
    assert.equal(res.status, 409);
    assert.equal((res.body as ErrorBody).error.code, 'run_finished');
    assert.match((res.body as ErrorBody).error.message, /already finished with status cancelled/);

    const viewer = (
      (await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'read', role: 'viewer' } })).body as { token: string }
    ).token;
    assert.equal((await api.call('POST', `/v1/runs/${cancelledId}/cancel`, { token: viewer })).status, 403);
    const missing = await api.call('POST', '/v1/runs/00000000-0000-4000-8000-000000000000/cancel', { token: OWNER });
    assert.equal(missing.status, 404);
    assert.equal((missing.body as ErrorBody).error.code, 'run_not_found');
  });
});
