/**
 * Element fingerprints (build plan 12.2, ADR 0048): a passing web run through the API stores one fingerprint per
 * targeted action, per project, flow file, step and action, replaced by later runs. Failing steps and checks store
 * none. Healing candidates (12.3): when the button is renamed, the run names it from the stored fingerprint. In both
 * executor modes. Needs Postgres with pgvector (CW_TEST_PG_HOST) and Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromiumInstalled } from '@chainwright/engine';
import { sql } from 'kysely';
import { pgEnabled, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const passing = `flow: Press the button
id: test.fingerprints
steps:
  - id: open
    channel: web
    actions:
      - goto: /page
      - fill: { target: { label: Your name }, value: Ada Lovelace }
      - click: { role: button, name: Log in }
  - id: check
    channel: web
    actions: [{ expect: { target: { text: Clicked }, visible: true } }]
`;

const failing = `flow: Expects the wrong text
id: test.fingerprints-failing
steps:
  - id: open
    channel: web
    actions:
      - goto: /page
      - click: { role: button, name: Log in }
      - expect: { target: { text: Never shown }, visible: true }
    timeout: 4s
`;

const chromium = await chromiumInstalled();
const skip = !pgEnabled ? 'set CW_TEST_PG_HOST to run' : !chromium ? 'Chromium is not installed' : false;

interface Row {
  flow_file: string;
  step_id: string;
  action_index: number;
  fingerprint: Record<string, unknown>;
  picture: string | null;
  embedding: string | null;
  embedding_model: string | null;
  run_id: string | null;
  environment: string | null;
}

for (const mode of RUN_MODES) describe(`element fingerprints (integration, ${mode})`, { skip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let heading = 'Welcome';
  let button = 'Log in';

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><title>Page</title><h1>${heading}</h1><p id="state">Waiting</p>` +
          '<form aria-label="Greeting"><label>Your name <input name="who"></label>' +
          `<button type="button" onclick="document.getElementById('state').textContent='Clicked'">${button}</button></form>`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-fingerprints-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'press.flow.yaml'), passing);
    await writeFile(join(root, 'flows', 'failing.flow.yaml'), failing);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'prints', name: 'Prints', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/prints/environments/local', { token: OWNER, body: { web: { baseUrl, screenshots: 'off', actionTimeout: '2s' } } });
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  const stored = async (): Promise<Row[]> =>
    (await api.db
      .selectFrom('element_fingerprints')
      .select(['flow_file', 'step_id', 'action_index', 'fingerprint', 'picture', sql<string | null>`embedding::text`.as('embedding'), 'embedding_model', 'run_id', 'environment'])
      .orderBy('flow_file')
      .orderBy('step_id')
      .orderBy('action_index')
      .execute()) as Row[];

  const run = async (path: string): Promise<RunView> =>
    (await api.call('POST', '/v1/projects/prints/runs', { token: OWNER, body: { environment: 'local', paths: [path], wait: true } })).body as RunView;

  it('stores one fingerprint per targeted action of a passing web step', async () => {
    const first = await run('press.flow.yaml');
    assert.equal(first.status, 'passed');

    const rows = await stored();
    // goto has no element and expect never heals: the fill and the click are stored.
    assert.deepEqual(rows.map((r) => [r.flow_file, r.step_id, r.action_index]), [
      ['press.flow.yaml', 'open', 1],
      ['press.flow.yaml', 'open', 2],
    ]);
    const [field, button] = rows as [Row, Row];
    assert.equal(field.fingerprint.role, 'textbox');
    assert.equal(field.fingerprint.name, 'Your name');
    assert.deepEqual(field.fingerprint.attributes, { name: 'who' });
    assert.equal(button.fingerprint.name, 'Log in');
    assert.deepEqual(button.fingerprint.target, { role: 'button', name: 'Log in' });
    assert.deepEqual(button.fingerprint.ancestors, ['form "Greeting"']);
    assert.deepEqual(button.fingerprint.labels, ['Welcome']);
    assert.ok(button.picture?.startsWith('iVBOR'), 'the element picture is kept beside the fingerprint');
    assert.equal(button.fingerprint.picture, undefined, 'and not inside it');
    assert.ok(rows.every((r) => r.run_id === first.id && r.environment === 'local'));
    assert.ok(!JSON.stringify(rows).includes('Ada Lovelace'), 'a typed value is never stored');
  });

  it('stores nothing for a step that did not pass', async () => {
    const result = await run('failing.flow.yaml');
    assert.equal(result.status, 'failed');
    assert.ok((await stored()).every((r) => r.flow_file !== 'failing.flow.yaml'));
  });

  it('replaces fingerprints with the latest run, keeping an embedding only while the element is unchanged', async () => {
    await api.db.updateTable('element_fingerprints').set({ embedding: '[0.5,0.25]', embedding_model: 'test-embedder' }).execute();

    const second = await run('press.flow.yaml');
    assert.equal(second.status, 'passed');
    let rows = await stored();
    assert.equal(rows.length, 2, 'replaced, not added');
    assert.ok(rows.every((r) => r.run_id === second.id));
    assert.ok(rows.every((r) => r.embedding === '[0.5,0.25]' && r.embedding_model === 'test-embedder'), 'unchanged elements keep their embedding');

    // The heading above the form is part of each fingerprint (its nearest label), so the elements changed.
    heading = 'Hello again';
    try {
      assert.equal((await run('press.flow.yaml')).status, 'passed');
    } finally {
      heading = 'Welcome';
    }
    rows = await stored();
    assert.deepEqual(rows.map((r) => r.fingerprint.labels), [['Your name', 'Hello again'], ['Hello again']]);
    assert.ok(rows.every((r) => r.embedding === null && r.embedding_model === null), 'a changed element drops its old embedding');
  });

  it('names the element a renamed button most likely is now, from the stored fingerprint (12.3)', async () => {
    // Fingerprints of the page as it is now (the last test changed its heading), then the button is renamed.
    assert.equal((await run('press.flow.yaml')).status, 'passed');
    button = 'Sign in';
    let result: RunView;
    try {
      result = await run('press.flow.yaml');
    } finally {
      button = 'Log in';
    }
    assert.equal(result.status, 'failed', 'suggest only proposes the fix');
    const detail = (await api.call('GET', `/v1/runs/${result.id}`, { token: OWNER })).body as RunDetail;
    const open = detail.steps.find((s) => s.stepId === 'open');
    assert.equal(open?.status, 'error');
    assert.match(open?.message ?? '', /Could not find button "Log in" within 2 s\. It is probably button "Sign in" now \(match 0\.\d+\)/);
    const heal = open?.heal as { from: unknown; candidate?: { target: unknown; score: number }; best: unknown[] } | null;
    assert.deepEqual(heal?.from, { role: 'button', name: 'Log in' });
    assert.deepEqual(heal?.candidate?.target, { role: 'button', name: 'Sign in' });
    assert.ok((heal?.candidate?.score ?? 0) >= 0.8);
    assert.equal(detail.steps.find((s) => s.stepId === 'check')?.heal, null, 'steps that did not heal say null');
  });
});
