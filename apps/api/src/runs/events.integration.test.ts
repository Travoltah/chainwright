/** GET /v1/runs/:runId/events against a real Postgres (skipped unless CW_TEST_PG_HOST is set). */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ErrorBody } from '../errors.js';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SECRET = 'sse-secret-value-123';

// Three steps; the second waits, so a client connects while the run is in progress.
const slowFlow = `flow: Slow flow
id: test.slow
steps:
  - id: first
    name: First call
    channel: api
    request: { url: "\${env.baseUrl}/fast" }
    assert: { status: 200 }
  - id: slow
    channel: api
    request: { url: "\${env.baseUrl}/slow", headers: { X-Token: "\${secrets.api_token}" } }
    assert: { status: 200, body.token: "\${secrets.api_token}" }
  - id: last
    channel: api
    request: { url: "\${env.baseUrl}/fast" }
    assert: { status: 201 }
`;

interface SseEvent {
  id: number;
  type: string;
  data: Record<string, unknown>;
}

/** Reads a whole event stream (it ends after run:finished). */
async function readEvents(base: string, runId: string, headers: Record<string, string> = {}): Promise<{ status: number; type: string | null; events: SseEvent[]; raw: string }> {
  const res = await fetch(`${base}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${OWNER}`, ...headers } });
  const raw = await res.text();
  const events = raw
    .split('\n\n')
    .map((block) => block.split('\n'))
    .filter((lines) => lines.some((l) => l.startsWith('event: ')))
    .map((lines) => {
      const field = (name: string): string => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2) ?? '';
      return { id: Number(field('id')), type: field('event'), data: JSON.parse(field('data')) as Record<string, unknown> };
    });
  return { status: res.status, type: res.headers.get('content-type'), events, raw };
}

for (const mode of RUN_MODES) describe(`run events (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let releaseSlow: () => void = () => undefined;
  let slowReached: Promise<void>;

  before(async () => {
    let reached: () => void = () => undefined;
    slowReached = new Promise((r) => (reached = r));
    const released = new Promise<void>((r) => (releaseSlow = r));
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/slow') {
        reached();
        void released.then(() => res.end(JSON.stringify({ token: req.headers['x-token'] })));
      } else res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-events-'));
    await mkdir(join(root, 'team'));
    await writeFile(join(root, 'team', 'slow.flow.yaml'), slowFlow);
    api = await startTestApi({
      executor: mode,
      bootstrapToken: OWNER,
      flowsRoot: root,
      secretProvider: { resolve: async () => ({ api_token: SECRET }), missingHint: () => 'test hint' },
    });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl }, secrets: ['api_token'] } });
  });

  after(async () => {
    releaseSlow();
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  let runId = '';
  let liveEvents: SseEvent[] = [];

  it('streams the events of a running flow in order, then ends', async () => {
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local' } });
    assert.equal(started.status, 202);
    runId = (started.body as RunView).id;
    await slowReached;

    // Connect while the slow step is waiting, then let it finish.
    const reading = readEvents(api.base, runId);
    setTimeout(() => releaseSlow(), 100);
    const { status, type, events, raw } = await reading;
    assert.equal(status, 200);
    assert.match(type ?? '', /text\/event-stream/);
    assert.deepEqual(events.map((e) => `${e.id} ${e.type}${e.data['stepId'] ? ` ${String(e.data['stepId'])}` : ''}`), [
      '0 run:queued',
      '1 run:started',
      '2 step:start first',
      '3 step:end first',
      '4 step:start slow',
      '5 step:end slow',
      '6 step:start last',
      '7 step:end last',
      '8 run:finished',
    ]);
    assert.equal(events[2]?.data['label'], 'First call');
    assert.equal(events[7]?.data['status'], 'failed');
    assert.equal(events[8]?.data['status'], 'failed');
    assert.ok(!raw.includes(SECRET), 'no secret value in the stream');
    assert.ok(raw.includes('••••'), 'the secret is masked');
    liveEvents = events;
  });

  it('replays a finished run from the database with the same events', async () => {
    const { events } = await readEvents(api.base, runId);
    assert.deepEqual(events, liveEvents);

    const detail = (await api.call('GET', `/v1/runs/${runId}`, { token: OWNER })).body as RunDetail;
    assert.deepEqual(
      events.filter((e) => e.type === 'step:end').map((e) => [e.data['stepId'], e.data['status'], e.data['message']]),
      detail.steps.map((s) => [s.stepId, s.status, s.message]),
    );
  });

  it('resumes after Last-Event-ID', async () => {
    const { events } = await readEvents(api.base, runId, { 'last-event-id': '5' });
    assert.deepEqual(events.map((e) => e.id), [6, 7, 8]);
  });

  it('answers 404 in the usual JSON shape for an unknown run, and 401 without a token', async () => {
    const res = await api.call('GET', '/v1/runs/00000000-0000-0000-0000-000000000000/events', { token: OWNER });
    assert.equal(res.status, 404);
    assert.equal((res.body as ErrorBody).error.code, 'run_not_found');
    const anon = await api.call('GET', `/v1/runs/${runId}/events`);
    assert.equal(anon.status, 401);
  });
});
