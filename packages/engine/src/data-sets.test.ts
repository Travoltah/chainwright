/** Data sets from files (`data: { set }`) and `secret:<name>` cells, ADR 0047. */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseFlow } from '@chainwright/flow-schema';
import { runFlowForRows } from './dataset-runner.js';
import { loadDataSetFile, loadFlowFile } from './flow-source.js';

let dir = '';
let server: Server;
let base = '';
let seen: string[] = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-data-sets-'));
  await mkdir(join(dir, 'data-sets'));
  server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers['x-pin'] ?? ''}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ pin: req.headers['x-pin'] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

const flowText = (set: string): string => `flow: Agent login
id: test.agents
data: { set: ${set} }
steps:
  - id: login
    channel: api
    request: { url: "\${env.base}/agents/\${data.agent}", headers: { x-pin: "\${data.pin}" } }
    assert: { status: 200, body.pin: "\${data.pin}" }
`;

describe('data set files', () => {
  it('reads <name>.csv, .yaml, .yml or .json, and refuses two files for one name', async () => {
    await writeFile(join(dir, 'data-sets', 'agents.csv'), '_label,agent,pin\nAgent 7,A7,secret:agent_07_pin\n');
    await writeFile(join(dir, 'data-sets', 'tiers.json'), '[{"tier":"gold"},{"tier":"basic"}]');
    assert.deepEqual(await loadDataSetFile('agents', join(dir, 'data-sets')), [{ _label: 'Agent 7', agent: 'A7', pin: 'secret:agent_07_pin' }]);
    assert.equal((await loadDataSetFile('tiers', join(dir, 'data-sets')))?.length, 2);
    assert.equal(await loadDataSetFile('missing', join(dir, 'data-sets')), undefined);
    await writeFile(join(dir, 'data-sets', 'tiers.yaml'), '- tier: gold\n');
    await assert.rejects(loadDataSetFile('tiers', join(dir, 'data-sets')), /Data set "tiers" is in both tiers\.yaml and tiers\.json; keep one of them/);
  });

  it('loads a flow\'s data set, warns when it is missing, and refuses secret values in it', async () => {
    const options = { dataSets: join(dir, 'data-sets'), dataSetsLabel: 'data-sets' };
    await writeFile(join(dir, 'agents.flow.yaml'), flowText('agents'));
    const ok = await loadFlowFile(join(dir, 'agents.flow.yaml'), dir, options);
    assert.ok(ok.flow, JSON.stringify(ok.issues));
    assert.equal(ok.rows?.length, 1);

    // Without a folder (the API), the rows are left for the caller.
    assert.equal((await loadFlowFile(join(dir, 'agents.flow.yaml'), dir)).rows, undefined);

    await writeFile(join(dir, 'missing.flow.yaml'), flowText('nobody'));
    const missing = await loadFlowFile(join(dir, 'missing.flow.yaml'), dir, options);
    assert.ok(missing.flow);
    assert.equal(missing.rows, undefined);
    assert.match(missing.issues.map((i) => `${i.level}: ${i.message}`).join('\n'), /^warning: Data set "nobody" is not in data-sets: add nobody\.csv/);

    await writeFile(join(dir, 'data-sets', 'plain.csv'), 'agent,pin\nA7,1234\n');
    await writeFile(join(dir, 'plain.flow.yaml'), flowText('plain'));
    const plain = await loadFlowFile(join(dir, 'plain.flow.yaml'), dir, options);
    assert.equal(plain.flow, undefined);
    assert.match(plain.issues.map((i) => i.message).join('\n'), /Data set plain row 1: "pin" looks like a secret value/);

    // Dataset files next to the flow are checked the same way.
    await writeFile(join(dir, 'pins.csv'), 'agent,pin\nA7,1234\n');
    await writeFile(join(dir, 'file.flow.yaml'), flowText('x').replace('data: { set: x }', 'data: pins.csv'));
    const file = await loadFlowFile(join(dir, 'file.flow.yaml'), dir);
    assert.equal(file.flow, undefined);
    assert.match(file.issues.map((i) => i.message).join('\n'), /pins\.csv row 1: "pin" looks like a secret value/);
  });
});

describe('secret cells in a run', () => {
  const flow = (): NonNullable<ReturnType<typeof parseFlow>['flow']> => {
    const { flow: f, issues } = parseFlow(flowText('agents'));
    assert.ok(f, JSON.stringify(issues));
    return f;
  };

  it('sends the secret a cell names, and masks it in the result', async () => {
    seen = [];
    const result = await runFlowForRows(flow(), [{ _label: 'Agent 7', agent: 'A7', pin: 'secret:agent_07_pin' }], {
      env: { base },
      secrets: { agent_07_pin: '4321' },
    });
    assert.equal(result.status, 'passed', JSON.stringify(result.rows.map((r) => r.result.steps.map((s) => s.message))));
    assert.deepEqual(seen, ['/agents/A7 4321']);
    const text = JSON.stringify(result);
    assert.ok(!text.includes('4321'), 'the secret value is masked everywhere');
  });

  it('fails the step with a plain message when the secret is not set', async () => {
    const result = await runFlowForRows(flow(), [{ agent: 'A8', pin: 'secret:agent_08_pin' }], { env: { base }, secrets: {} });
    assert.equal(result.status, 'failed');
    assert.match(result.rows[0]?.result.steps[0]?.message ?? '', /data\.pin refers to the secret "agent_08_pin", which is not set\. Set the CW_SECRET_AGENT_08_PIN environment variable/);
  });
});
