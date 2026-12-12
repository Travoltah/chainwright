/**
 * Evidence files (build plan slice 2.7): a web flow run through the API keeps its screenshots in S3-compatible
 * storage, and GET /v1/runs/:runId links to them with short-lived signed URLs, in both executor modes. Slice 6.7b:
 * browser videos and Playwright traces are kept the same way, as the run's recordings.
 * Needs Postgres (CW_TEST_PG_HOST), an S3 server (CW_TEST_S3_ENDPOINT), Playwright's Chromium and its ffmpeg.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromiumInstalled } from '@chainwright/engine';
import type { S3ArtifactStore } from '@chainwright/runs';
import { pgEnabled, RUN_MODES, s3Enabled, startTestApi, testArtifactStore, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const webFlow = `flow: Press the button
id: test.web-evidence
steps:
  - id: open
    channel: web
    actions: [{ goto: /page }, { click: { role: button, name: Press } }]
  - id: check
    channel: web
    actions: [{ expect: { target: { text: Clicked }, visible: true } }]
`;

const chromium = await chromiumInstalled();
const skip = !pgEnabled
  ? 'set CW_TEST_PG_HOST to run'
  : !s3Enabled
    ? 'set CW_TEST_S3_ENDPOINT to run'
    : !chromium
      ? 'Chromium is not installed'
      : false;

interface StepEvidence {
  kind: string;
  content: string;
  contentType?: string;
  artifact?: { key: string; bytes: number };
  download?: { url: string; expiresAt: string } | null;
}

for (const mode of RUN_MODES) describe(`evidence files (integration, ${mode})`, { skip }, () => {
  let api: TestApi;
  let store: S3ArtifactStore;
  let server: Server;
  let root: string;

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<!doctype html><title>Page</title><p id="state">Waiting</p>' +
          '<button onclick="document.getElementById(\'state\').textContent=\'Clicked\'">Press</button>',
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-evidence-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'web.flow.yaml'), webFlow);
    store = testArtifactStore();
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, artifacts: store });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'web', name: 'Web', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/web/environments/local', { token: OWNER, body: { web: { baseUrl, screenshots: 'every-step' } } });
    await api.call('PUT', '/v1/projects/web/environments/recorded', { token: OWNER, body: { web: { baseUrl, video: 'on', trace: 'on' } } });
  });

  after(async () => {
    await api?.close();
    store?.destroy();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('shows the screenshots of a web flow through short-lived download links', async () => {
    const run = (await api.call('POST', '/v1/projects/web/runs', { token: OWNER, body: { environment: 'local', wait: true } })).body as RunView;
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(detail.status, 'passed', JSON.stringify(detail.steps.map((s) => s.message)));

    for (const step of detail.steps) {
      const shots = (step.evidence as StepEvidence[]).filter((e) => e.kind === 'screenshot');
      assert.equal(shots.length, 1, `one screenshot for ${step.stepId}`);
      const shot = shots[0] as StepEvidence;
      assert.equal(shot.content, '', 'the image itself is not in the database');
      assert.match(shot.artifact?.key ?? '', new RegExp(`^runs/${run.id}/.+/\\d+-screenshot\\.png$`));
      assert.ok(shot.download, 'a download link');
      const expires = Date.parse(shot.download.expiresAt) - Date.now();
      assert.ok(expires > 0 && expires <= 300_000, 'the link expires within the configured time');

      // The link works on its own, without the API token.
      const res = await fetch(shot.download.url);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      const body = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(body.subarray(0, 8), PNG_SIGNATURE);
      assert.equal(body.length, shot.artifact?.bytes);
    }

    const stored = await api.db.selectFrom('run_steps').select('evidence').where('run_id', '=', run.id).execute();
    assert.ok(!JSON.stringify(stored).includes('iVBORw0KGgo'), 'no base64 image in run_steps');
    assert.ok(!JSON.stringify(stored).includes('X-Amz-Signature'), 'links are made when asked for, never stored');
    assert.deepEqual(detail.recordings, [], 'nothing recorded when the environment does not ask');
  });

  it("keeps the run's browser video and Playwright trace, with download links", async () => {
    const run = (await api.call('POST', '/v1/projects/web/runs', { token: OWNER, body: { environment: 'recorded', wait: true } })).body as RunView;
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(detail.status, 'passed', JSON.stringify(detail.steps.map((s) => s.message)));
    assert.equal(detail.recordings.length, 1, 'one recording for the one flow run');
    const recording = detail.recordings[0];
    assert.equal(recording?.file, 'web.flow.yaml');
    assert.equal(recording?.flowId, 'test.web-evidence');
    const files = (recording?.evidence ?? []) as StepEvidence[];
    assert.deepEqual(files.map((e) => e.kind), ['video', 'trace']);
    const expected: Record<string, { type: string; start: Buffer }> = {
      video: { type: 'video/webm', start: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]) },
      trace: { type: 'application/zip', start: Buffer.from('PK') },
    };
    for (const file of files) {
      const want = expected[file.kind] as { type: string; start: Buffer };
      assert.equal(file.content, '');
      assert.match(file.artifact?.key ?? '', new RegExp(`^runs/${run.id}/.+-${file.kind}\\.(webm|zip)$`));
      assert.ok(file.download, `a download link for the ${file.kind}`);
      const res = await fetch(file.download.url);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), want.type);
      const body = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(body.subarray(0, want.start.length), want.start);
      assert.equal(body.length, file.artifact?.bytes);
    }
    const stored = await api.db.selectFrom('run_recordings').select('evidence').where('run_id', '=', run.id).execute();
    assert.equal(stored.length, 1);
    assert.ok(JSON.stringify(stored).length < 2_000, 'only keys are in the database, not the files');
  });
});
