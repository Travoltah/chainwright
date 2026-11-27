import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runSuite, type SuiteEvent } from './suite-runner.js';
import { toJUnitXml } from './report/junit.js';

let server: Server;
let baseUrl = '';

before(async () => {
  server = createServer((req, res) => {
    const code = Number(/^\/status\/(\d+)/.exec(req.url ?? '')?.[1] ?? 200);
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

function flow(id: string, statusCode: number, extra = ''): Flow {
  const { flow: f, issues } = parseFlow(
    `flow: Flow ${id}\nid: ${id}\n${extra}steps:\n  - id: call\n    channel: api\n    request: { url: "\${env.api}/status/${statusCode}" }\n    assert: { status: 200 }\n`,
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
});
