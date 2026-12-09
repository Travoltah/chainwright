/**
 * Flows of a run with parallelFlows run at the same time through the API, in-process and through Temporal
 * (ADR 0036). Skipped unless CW_TEST_PG_HOST is set; the Temporal mode also needs CW_TEST_TEMPORAL=1.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

// Every flow waits at /together, which answers only once three requests are waiting: flows that ran one after
// another would each time out there.
const flowFile = (name: string): string => `flow: ${name}
id: test.${name.toLowerCase()}
steps:
  - id: meet
    channel: api
    request: { url: "\${env.baseUrl}/together" }
    assert: { status: 200 }
    timeout: 2s
  - id: after
    channel: api
    request: { url: "\${env.baseUrl}/fast" }
    assert: { status: 200 }
`;

interface SseEvent {
  id: number;
  type: string;
  data: Record<string, unknown>;
}

async function readEvents(base: string, runId: string): Promise<SseEvent[]> {
  const res = await fetch(`${base}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${OWNER}` } });
  return (await res.text())
    .split('\n\n')
    .map((block) => block.split('\n'))
    .filter((lines) => lines.some((l) => l.startsWith('event: ')))
    .map((lines) => {
      const field = (name: string): string => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2) ?? '';
      return { id: Number(field('id')), type: field('event'), data: JSON.parse(field('data')) as Record<string, unknown> };
    });
}

for (const mode of RUN_MODES) describe(`parallel flows (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let waiting: ServerResponse[] = [];

  before(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/together') return void res.end('{}');
      waiting.push(res);
      if (waiting.length < 3) return;
      for (const r of waiting) r.end('{"met":true}');
      waiting = [];
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-parallel-flows-'));
    await mkdir(join(root, 'team'));
    for (const name of ['Ann', 'Ben', 'Cy']) await writeFile(join(root, 'team', `${name.toLowerCase()}.flow.yaml`), flowFile(name));
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    for (const r of waiting) r.destroy();
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function finished(id: string): Promise<RunDetail> {
    let run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    for (let i = 0; i < 400 && ['queued', 'running'].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    }
    return run;
  }

  it('runs the flows at the same time and records every step under its flow', async () => {
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', parallelFlows: 3 } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = (started.body as RunView).id;
    const live = readEvents(api.base, id);
    const run = await finished(id);
    assert.equal(run.status, 'passed', JSON.stringify(run.steps.map((s) => [s.flowId, s.stepId, s.message])));
    assert.equal((run.selection as { parallelFlows?: number }).parallelFlows, 3);

    // Each flow's two steps, in order, whatever the interleaving across flows; positions are unique.
    const byFlow = new Map<string, string[]>();
    for (const s of [...run.steps].sort((a, b) => a.position - b.position)) byFlow.set(s.flowId, [...(byFlow.get(s.flowId) ?? []), s.stepId]);
    assert.deepEqual([...byFlow.entries()].sort(), [
      ['test.ann', ['meet', 'after']],
      ['test.ben', ['meet', 'after']],
      ['test.cy', ['meet', 'after']],
    ]);
    assert.equal(new Set(run.steps.map((s) => s.position)).size, 6);
    // The summary keeps suite order.
    const summary = run.summary as { flows: { flowId: string; status: string }[] };
    assert.deepEqual(summary.flows.map((f) => [f.flowId, f.status]), [['test.ann', 'passed'], ['test.ben', 'passed'], ['test.cy', 'passed']]);

    // The live stream misses nothing (ids only grow), gives each step's start and end the same position and flow,
    // and matches the replay from the database.
    const events = await live;
    assert.deepEqual(events.map((e) => e.id), [...events.map((e) => e.id)].sort((a, b) => a - b));
    const ends = new Map(events.filter((e) => e.type === 'step:end').map((e) => [e.data['position'], e.data]));
    const starts = events.filter((e) => e.type === 'step:start');
    assert.equal(ends.size, 6);
    assert.equal(starts.length, 6);
    for (const start of starts) {
      const end = ends.get(start.data['position']);
      assert.deepEqual([end?.['stepId'], end?.['flowId']], [start.data['stepId'], start.data['flowId']]);
    }
    assert.deepEqual(await readEvents(api.base, run.id), events);
  });

  it('runs the flows one after another without parallelFlows, and refuses a limit above 16', async () => {
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths: ['ann.flow.yaml', 'ben.flow.yaml'] } });
    const run = await finished((started.body as RunView).id);
    assert.equal(run.status, 'failed');
    assert.match(run.steps.find((s) => s.flowId === 'test.ann' && s.stepId === 'meet')?.message ?? '', /Timed out|took too long|did not answer/i);
    for (const r of waiting) r.destroy();
    waiting = [];

    const refused = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { parallelFlows: 17 } });
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(refused.body), /parallelFlows/);
  });
});
