/**
 * Visual checks in a real browser (build plan 16.1): a baseline is written with --update-screenshots, the same page
 * passes, a changed page fails with a difference image, and masked areas are not compared. Needs Chromium:
 *   npx playwright-core install chromium chromium-headless-shell
 * and is skipped when it is not installed.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { fileBaselines } from '../baselines.js';
import { runFlow } from '../runner.js';
import { decodePng } from '../visual.js';
import { createDefaultAdapters, type AdapterRegistry } from './registry.js';
import { parseWebConfig } from './web.js';

const browserInstalled = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

describe('Visual checks (browser)', { skip: browserInstalled ? false : 'Chromium is not installed' }, () => {
  let server: Server;
  let adapters: AdapterRegistry;
  let root = '';
  /** The colour of the pay button; tests change it. */
  let colour = '#1a7f37';
  let clock = 0;

  const page = () => `<!doctype html><title>Checkout</title>
    <style>body { font: 16px sans-serif; margin: 20px } button { background: ${colour}; color: white; border: 0; padding: 12px 24px }</style>
    <h1>Checkout</h1><p>Total: KES 1,700.00</p><button>Pay now</button>
    <p id="clock">Updated ${clock++} seconds ago</p>`;

  const flow = (check: string): Flow => {
    const { flow: f, issues } = parseFlow(`flow: Checkout looks right
id: test.visual.checkout
steps:
  - id: look
    channel: web
    actions:
      - goto: /checkout
      - ${check}
`);
    assert.ok(f, JSON.stringify(issues));
    return f;
  };
  const run = (check: string, update = false) =>
    runFlow(flow(check), { adapters, file: 'flows/checkout.flow.yaml', baselines: fileBaselines(root, { update }) });

  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(req.url === '/checkout' ? 200 : 404, { 'content-type': 'text/html' });
      res.end(req.url === '/checkout' ? page() : 'Not found');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    adapters = createDefaultAdapters({ web: parseWebConfig({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, actionTimeout: '2s', screenshots: 'off' }) });
    root = await mkdtemp(join(tmpdir(), 'cw-visual-'));
  });

  after(async () => {
    await adapters?.close();
    server?.closeAllConnections();
    server?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const MASKED = 'expect: { screenshot: checkout, mask: [{ css: "#clock" }] }';

  it('fails without a baseline, and --update-screenshots writes one next to the flow', async () => {
    const first = await run(MASKED);
    assert.equal(first.status, 'failed');
    assert.match(first.steps[0]?.message ?? '', /There is no baseline for screenshot "checkout" yet\..*cw run --update-screenshots/);
    assert.deepEqual(first.steps[0]?.evidence.filter((e) => e.kind === 'screenshot').map((e) => e.label), ['Screenshot: checkout']);
    assert.deepEqual(first.steps[0]?.visual, { name: 'checkout', variant: 'chromium', outcome: 'missing', ratio: null }, 'the step says which screenshot, for review');

    const update = await run(MASKED, true);
    assert.equal(update.status, 'passed', update.steps[0]?.message);
    assert.match(update.steps[0]?.evidence.find((e) => e.kind === 'transcript')?.content ?? '', /baseline written: flows\/screenshots\/test\.visual\.checkout\/checkout-chromium\.png/);
    assert.deepEqual(await readdir(join(root, 'flows', 'screenshots', 'test.visual.checkout')), ['checkout-chromium.png']);
  });

  it('passes the same page, with the changing clock masked (the 16.1 done-when, part 1)', async () => {
    const same = await run(MASKED);
    assert.equal(same.status, 'passed', same.steps[0]?.message);
    assert.match(same.steps[0]?.evidence.find((e) => e.kind === 'transcript')?.content ?? '', /compare the page with screenshot "checkout" \(matches its baseline\)/);
  });

  it('fails a changed page with the baseline, the screenshot and a difference image (the 16.1 done-when, part 2)', async () => {
    colour = '#cf222e';
    try {
      const changed = await run(MASKED);
      assert.equal(changed.status, 'failed');
      assert.match(changed.steps[0]?.message ?? '', /Screenshot "checkout" differs from its baseline: [\d.]+% of pixels changed \(\d+\), 0% allowed\. Look at the difference image/);
      const shots = changed.steps[0]?.evidence.filter((e) => e.kind === 'screenshot') ?? [];
      assert.deepEqual(shots.map((e) => e.label), ['Screenshot: checkout', 'Baseline: checkout', 'Difference: checkout']);
      assert.equal(changed.steps[0]?.visual?.outcome, 'changed');
      assert.ok((changed.steps[0]?.visual?.ratio ?? 0) > 0);
      const diff = decodePng(Buffer.from(shots[2]?.content ?? '', 'base64'));
      let red = 0;
      for (let i = 0; i < diff.data.length; i += 4) if (diff.data[i] === 255 && diff.data[i + 1] === 0 && diff.data[i + 2] === 0) red++;
      assert.ok(red > 100, `the button shows in red (${red} pixels)`);
      assert.equal((await run('expect: { screenshot: checkout, mask: [{ css: "#clock" }], tolerance: 0.5 }')).status, 'passed', 'within a generous tolerance');
    } finally {
      colour = '#1a7f37';
    }
  });

  it('fails the same page without the mask, because the clock moved', async () => {
    const unmasked = await run('expect: { screenshot: checkout }');
    assert.equal(unmasked.status, 'failed');
    assert.match(unmasked.steps[0]?.message ?? '', /differs from its baseline/);
  });

  it('checks one element, and ends in error in a run without baselines', async () => {
    assert.equal((await run('expect: { screenshot: pay-button, target: { role: button, name: Pay now } }', true)).status, 'passed');
    assert.equal((await run('expect: { screenshot: pay-button, target: { role: button, name: Pay now } }')).status, 'passed');
    const none = await runFlow(flow('expect: { screenshot: checkout }'), { adapters });
    assert.equal(none.steps[0]?.status, 'error', 'a run that cannot compare is not a failed check');
    assert.match(none.steps[0]?.message ?? '', /This run keeps no baseline screenshots, so "checkout" cannot be compared/);
  });
});
