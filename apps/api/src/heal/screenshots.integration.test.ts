/**
 * Screenshot reviews (build plan 16.1b, ADR 0057): a visual check in a run through the API (in both executor modes)
 * with no baseline fails and opens a review; approving it makes the next run pass; a changed page fails again with
 * the baseline and a difference image, and approving that makes the next run pass too. Needs Postgres
 * (CW_TEST_PG_HOST) and Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromiumInstalled } from '@chainwright/engine';
import type { ErrorBody } from '../errors.js';
import type { RunDetail, RunView } from '../runs/runs.controller.js';
import { pgEnabled, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { ScreenshotReviewView } from './screenshots.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const looks = `flow: Checkout looks right
id: test.screenshots
steps:
  - id: look
    channel: web
    actions:
      - goto: /checkout
      - expect: { screenshot: checkout, mask: [{ css: "#clock" }] }
`;

const chromium = await chromiumInstalled();
const skip = !pgEnabled ? 'set CW_TEST_PG_HOST to run' : !chromium ? 'Chromium is not installed' : false;

for (const mode of RUN_MODES) describe(`screenshot reviews (integration, ${mode})`, { skip }, () => {
  let api: TestApi;
  let server: Server;
  let root = '';
  let colour = '#1a7f37';
  let clock = 0;

  const call = (method: string, path: string, body?: unknown) => api.call(method, path, { token: OWNER, ...(body === undefined ? {} : { body }) });
  const run = async (): Promise<RunView> => (await call('POST', '/v1/projects/looks/runs', { environment: 'local', paths: ['looks.flow.yaml'], wait: true })).body as RunView;
  const open = async (): Promise<ScreenshotReviewView[]> => ((await call('GET', '/v1/projects/looks/screenshot-reviews')).body as { reviews: ScreenshotReviewView[] }).reviews;

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><title>Checkout</title><style>body{font:16px sans-serif;margin:20px}button{background:${colour};color:#fff;border:0;padding:12px 24px}</style>` +
          `<h1>Checkout</h1><button>Pay now</button><p id="clock">Updated ${clock++} seconds ago</p>`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    root = await mkdtemp(join(tmpdir(), 'cw-api-screenshots-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'looks.flow.yaml'), looks);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await call('POST', '/v1/projects', { slug: 'looks', name: 'Looks', flowsPath: 'flows' });
    await call('PUT', '/v1/projects/looks/environments/local', { web: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, screenshots: 'off', actionTimeout: '2s' } });
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('fails a check with no baseline and opens a review; approving it makes the next run pass', async () => {
    const first = await run();
    assert.equal(first.status, 'failed');
    const detail = (await call('GET', `/v1/runs/${first.id}`)).body as RunDetail;
    assert.match(detail.steps[0]?.message ?? '', /There is no baseline for screenshot "checkout" yet\. Look at the screenshot in its review \(GET \/v1\/projects\/looks\/screenshot-reviews\)/);
    assert.deepEqual(detail.steps[0]?.visual, { name: 'checkout', variant: 'chromium', outcome: 'missing', ratio: null }, 'the run view says which check failed');

    const [review] = await open();
    assert.equal(review?.outcome, 'missing');
    assert.deepEqual([review?.file, review?.flowId, review?.stepId, review?.name, review?.browser, review?.status, review?.lastRunId], ['looks.flow.yaml', 'test.screenshots', 'look', 'checkout', 'chromium', 'open', first.id]);
    assert.ok(review?.pictures.screenshot.startsWith('iVBOR'));
    assert.equal(review?.pictures.baseline, null);

    const approved = await call('POST', `/v1/projects/looks/screenshot-reviews/${review?.id}/approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((approved.body as ScreenshotReviewView).status, 'approved');
    assert.equal((approved.body as ScreenshotReviewView).decidedBy, 'bootstrap');
    assert.equal((await run()).status, 'passed', 'the approved screenshot is the baseline');
    assert.deepEqual(await open(), []);
  });

  it('fails a changed page with the baseline and the difference; approving the change makes the next run pass (the 16.1b done-when)', async () => {
    colour = '#cf222e';
    const changed = await run();
    assert.equal(changed.status, 'failed');
    const [review] = await open();
    assert.equal(review?.outcome, 'changed');
    assert.ok((review?.ratio ?? 0) > 0);
    assert.ok(review?.pictures.baseline?.startsWith('iVBOR') && review.pictures.difference?.startsWith('iVBOR'), 'the baseline and the difference are kept');
    assert.equal(review?.seen, 1, 'an approved review opens again, counting from one');

    const again = await run();
    assert.equal(again.status, 'failed');
    assert.equal((await open())[0]?.seen, 2, 'the same review counts the second run');

    assert.equal((await call('POST', `/v1/projects/looks/screenshot-reviews/${review?.id}/approve`)).status, 200);
    assert.equal((await run()).status, 'passed', 'the changed page is the baseline now');

    const audit = await api.db.selectFrom('audit_log').select(['action', 'target_id']).where('action', 'like', 'screenshot.%').execute();
    assert.equal(audit.filter((a) => a.action === 'screenshot.approve').length, 2);
  });

  it('dismisses a review without changing the baseline, and explains unknown reviews', async () => {
    colour = '#0969da';
    assert.equal((await run()).status, 'failed');
    const [review] = await open();
    const dismissed = await call('POST', `/v1/projects/looks/screenshot-reviews/${review?.id}/dismiss`);
    assert.equal((dismissed.body as ScreenshotReviewView).status, 'dismissed');
    assert.equal((await run()).status, 'failed', 'the baseline did not change');
    assert.equal((await open())[0]?.status, 'open', 'a run that still differs opens it again');

    const approved = await call('POST', `/v1/projects/looks/screenshot-reviews/${review?.id}/approve`);
    assert.equal(approved.status, 200);
    const late = await call('POST', `/v1/projects/looks/screenshot-reviews/${review?.id}/dismiss`);
    assert.equal(late.status, 409);
    assert.equal((late.body as ErrorBody).error.code, 'review_decided');
    const missing = await call('GET', '/v1/projects/looks/screenshot-reviews/not-an-id');
    assert.equal(missing.status, 404);
    assert.match((missing.body as ErrorBody).error.message, /has no screenshot review with id "not-an-id"/);
  });
});
