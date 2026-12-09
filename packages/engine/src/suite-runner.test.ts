import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runSuite, type SuiteEvent } from './suite-runner.js';
import { toJUnitXml } from './report/junit.js';

let server: Server;
let baseUrl = '';
/** Requests being answered now, and the most there were at once. */
let inFlight = 0;
let mostInFlight = 0;
/** Requests to /together wait here until enough have arrived. */
let waiting: (() => void)[] = [];

before(async () => {
  server = createServer((req, res) => {
    const reply = (code: number): void => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    };
    const together = /^\/together\/(\d+)/.exec(req.url ?? '');
    if (together) {
      // Answers only once this many requests are waiting at the same time.
      waiting.push(() => reply(200));
      if (waiting.length >= Number(together[1])) {
        for (const release of waiting) release();
        waiting = [];
      }
      return;
    }
    const slow = /^\/slow\/(\d+)\/(\d+)/.exec(req.url ?? '');
    if (slow) {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        reply(Number(slow[2]));
      }, Number(slow[1]));
      return;
    }
    reply(Number(/^\/status\/(\d+)/.exec(req.url ?? '')?.[1] ?? 200));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

function flow(id: string, statusCode: number, extra = '', path = `status/${statusCode}`): Flow {
  const { flow: f, issues } = parseFlow(
    `flow: Flow ${id}\nid: ${id}\n${extra}steps:\n  - id: call\n    channel: api\n    request: { url: "\${env.api}/${path}" }\n    assert: { status: 200 }\n`,
  );
  assert.ok(f, JSON.stringify(issues));
  return f;
}

describe('runSuite', () => {
  it('runs every flow, including dataset flows, and combines the status', async () => {
    const events: string[] = [];
    const suite = await runSuite(
      [
        { file: 'a.flow.yaml', flow: flow('a', 200) },
        { file: 'b.flow.yaml', flow: flow('b', 500) },
        { file: 'c.flow.yaml', flow: flow('c', 200), rows: [{ n: 1 }, { n: 2 }], rowNumbers: [1, 2] },
      ],
      {
        name: 'smoke',
        env: { api: baseUrl },
        onFlow: (e: SuiteEvent) =>
          events.push(e.type === 'flow:start' ? `start ${e.index + 1}/${e.total} ${e.entry.file}` : `end ${e.result.file} ${e.result.status}`),
      },
    );
    assert.equal(suite.status, 'failed');
    assert.deepEqual(
      suite.flows.map((f) => [f.file, f.status]),
      [
        ['a.flow.yaml', 'passed'],
        ['b.flow.yaml', 'failed'],
        ['c.flow.yaml', 'passed'],
      ],
    );
    assert.deepEqual(suite.notRun, []);
    assert.equal(events.length, 6);
    assert.equal(events[0], 'start 1/3 a.flow.yaml');

    const xml = toJUnitXml(suite);
    assert.match(xml, /<testsuites name="smoke" tests="4" failures="1" errors="0" skipped="0"/);
    assert.match(xml, /<testsuite name="Flow c \[row 2\]"/);
  });

  it('stops after the first failure with failFast and lists the rest as not run', async () => {
    const suite = await runSuite(
      [
        { file: 'a.flow.yaml', flow: flow('a', 503) },
        { file: 'b.flow.yaml', flow: flow('b', 200) },
      ],
      { env: { api: baseUrl }, failFast: true },
    );
    assert.equal(suite.flows.length, 1);
    assert.deepEqual(suite.notRun, ['b.flow.yaml']);
    assert.match(toJUnitXml(suite), /Not run \(stopped by --fail-fast or a cancellation\)[\s\S]*name="b\.flow\.yaml"[\s\S]*<skipped/);
  });

  it('starts no more flows once the run is cancelled', async () => {
    const controller = new AbortController();
    const suite = await runSuite(
      [
        { file: 'a.flow.yaml', flow: flow('a', 200) },
        { file: 'b.flow.yaml', flow: flow('b', 200) },
      ],
      { env: { api: baseUrl }, signal: controller.signal, onFlow: (e) => e.type === 'flow:end' && controller.abort() },
    );
    assert.deepEqual(suite.flows.map((f) => f.file), ['a.flow.yaml']);
    assert.deepEqual(suite.notRun, ['b.flow.yaml']);
  });

  it('fails when a flow file could not be prepared, and reports it', async () => {
    const suite = await runSuite([{ file: 'a.flow.yaml', flow: flow('a', 200) }], {
      env: { api: baseUrl },
      problems: [{ file: 'broken.flow.yaml', message: '2 errors; run cw validate' }],
    });
    assert.equal(suite.flows[0]?.status, 'passed');
    assert.equal(suite.status, 'failed');
    const xml = toJUnitXml(suite);
    assert.match(xml, /tests="2" failures="0" errors="1"/);
    assert.match(xml, /<testcase classname="chainwright\.files" name="broken\.flow\.yaml"[\s\S]*<error message="2 errors; run cw validate"/);
  });

  it('runs flows one after another unless parallelFlows is set', async () => {
    mostInFlight = 0;
    const entries = ['a', 'b', 'c'].map((id) => ({ file: `${id}.flow.yaml`, flow: flow(id, 200, '', 'slow/60/200') }));
    const suite = await runSuite(entries, { env: { api: baseUrl } });
    assert.equal(suite.status, 'passed');
    assert.equal(mostInFlight, 1);
  });

  it('runs up to parallelFlows flows at the same time, keeping results in suite order', async () => {
    mostInFlight = 0;
    const entries = [
      // The first flow is the slowest, so it ends last.
      { file: 'a.flow.yaml', flow: flow('a', 200, '', 'slow/300/200') },
      ...['b', 'c', 'd', 'e'].map((id) => ({ file: `${id}.flow.yaml`, flow: flow(id, 200, '', 'slow/60/200') })),
    ];
    const ended: string[] = [];
    const suite = await runSuite(entries, { env: { api: baseUrl }, parallelFlows: 2, onFlow: (e) => e.type === 'flow:end' && ended.push(e.result.file) });
    assert.equal(suite.status, 'passed');
    assert.equal(mostInFlight, 2);
    assert.deepEqual(suite.flows.map((f) => f.file), ['a.flow.yaml', 'b.flow.yaml', 'c.flow.yaml', 'd.flow.yaml', 'e.flow.yaml']);
    assert.notEqual(ended[0], 'a.flow.yaml', 'a slower flow does not hold up the others');
  });

  it('tells which flow and row each step event belongs to', async () => {
    // Each request waits until all three have arrived, so this passes only if the flows run together.
    const entries = [
      { file: 'a.flow.yaml', flow: flow('a', 200, '', 'together/3') },
      { file: 'b.flow.yaml', flow: flow('b', 200, '', 'together/3'), rows: [{ n: 1 }, { n: 2 }], rowNumbers: [1, 2], rowConcurrency: 2 },
    ];
    const seen: string[] = [];
    const rows: string[] = [];
    const suite = await runSuite(entries, {
      env: { api: baseUrl },
      parallelFlows: 2,
      onEvent: (e, row, f) => e.type === 'step:end' && seen.push(`${f.index}:${f.file}:${f.flowId}:${row?.row ?? '-'}`),
      onRow: (e, f) => e.type === 'row:end' && rows.push(`${f.file}:${e.run.row}`),
    });
    assert.equal(suite.status, 'passed');
    assert.deepEqual(seen.sort(), ['0:a.flow.yaml:a:-', '1:b.flow.yaml:b:1', '1:b.flow.yaml:b:2']);
    assert.deepEqual(rows.sort(), ['b.flow.yaml:1', 'b.flow.yaml:2']);
  });

  it('with failFast starts no more flows after a failure, and lets the running ones finish', async () => {
    const suite = await runSuite(
      [
        { file: 'a.flow.yaml', flow: flow('a', 500, '', 'slow/20/500') },
        { file: 'b.flow.yaml', flow: flow('b', 200, '', 'slow/200/200') },
        { file: 'c.flow.yaml', flow: flow('c', 200) },
        { file: 'd.flow.yaml', flow: flow('d', 200) },
      ],
      { env: { api: baseUrl }, failFast: true, parallelFlows: 2 },
    );
    assert.equal(suite.status, 'failed');
    assert.deepEqual(suite.flows.map((f) => [f.file, f.status]), [['a.flow.yaml', 'failed'], ['b.flow.yaml', 'passed']]);
    assert.deepEqual(suite.notRun, ['c.flow.yaml', 'd.flow.yaml']);
  });
});
