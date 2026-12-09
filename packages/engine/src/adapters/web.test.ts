/**
 * Browser tests against a small local "agent portal". They need Chromium:
 *   npx playwright-core install chromium chromium-headless-shell
 * and are skipped when it is not installed.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { runFlowForRows } from '../dataset-runner.js';
import { createDefaultAdapters, type AdapterRegistry } from './registry.js';
import { parseWebConfig, WebAdapter } from './web.js';

const browserInstalled = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const PAGES: Record<string, string> = {
  '/widgets': `<!doctype html><title>Widgets</title>
    <button disabled>Save</button> <a href="#one">One</a> <a href="#two">Two</a>`,
  '/login': `<!doctype html><title>Agent portal: sign in</title>
    <h1>Sign in</h1>
    <form id="f">
      <label>Username <input name="u"></label>
      <label>Password <input name="p" type="password"></label>
      <label>Branch <select name="b"><option value="nbo">Nairobi</option><option value="mba">Mombasa</option></select></label>
      <button type="submit">Log in</button>
    </form>
    <p id="msg" role="alert"></p>
    <script>
      document.getElementById('f').onsubmit = (e) => {
        e.preventDefault();
        const f = e.target;
        if (f.p.value !== 'pass1234') { document.getElementById('msg').textContent = 'Wrong password'; return; }
        localStorage.setItem('user', f.u.value + '@' + f.b.value);
        location.href = '/txns';
      };
    </script>`,
  '/txns': `<!doctype html><title>Agent portal: transactions</title>
    <div id="app"></div>
    <script>
      const user = localStorage.getItem('user');
      const app = document.getElementById('app');
      if (!user) { app.innerHTML = '<h1>Please log in</h1>'; }
      else {
        app.innerHTML = '<h1>Transactions</h1><p data-testid="who">Signed in as ' + user + '</p>' +
          '<label>Search <input id="q"></label>' +
          '<table><thead><tr><th>Reference</th><th>Amount</th><th>Status</th></tr></thead><tbody>' +
          '<tr><td>TX9F2K</td><td>500.00</td><td><a href="/tx/TX9F2K" data-ref="TX9F2K">Completed</a></td></tr>' +
          '<tr><td>TX9E71</td><td>1,200.00</td><td><a href="/tx/TX9E71" data-ref="TX9E71">Pending</a></td></tr>' +
          '</tbody></table><p id="late"></p>';
        document.getElementById('q').oninput = (e) => {
          for (const tr of document.querySelectorAll('tbody tr')) tr.hidden = !tr.textContent.includes(e.target.value);
        };
        setTimeout(() => { document.getElementById('late').textContent = 'Daily total 1,700.00'; }, 400);
      }
    </script>`,
};

let server: Server;
let baseUrl = '';
let adapters: AdapterRegistry;

before(async () => {
  server = createServer((req, res) => {
    const html = PAGES[(req.url ?? '').split('?')[0] ?? ''];
    res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' });
    res.end(html ?? '<h1>Not found</h1>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  adapters = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '3s' }) });
});

after(async () => {
  await adapters?.close();
  server.closeAllConnections();
  server.close();
});

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const LOGIN_STEP = `
  - id: login
    name: Log in to the agent portal
    channel: web
    actions:
      - goto: /login
      - fill: { target: { label: Username }, value: "\${env.user}" }
      - fill: { target: { label: Password }, value: "\${secrets.portal_password}" }
      - select: { target: { label: Branch }, option: Mombasa }
      - click: { role: button, name: Log in }
      - waitFor: { role: heading, name: Transactions }
`;

describe('Web channel (browser)', { skip: browserInstalled ? false : 'Chromium is not installed' }, () => {
  it('logs in, checks the transaction and passes values to later steps', async () => {
    const flow = flowFrom(`
flow: Portal check
id: test.web.portal
context: { ref: TX9F2K }
steps:${LOGIN_STEP}
  - id: verify
    name: Confirm the transaction shows as Completed
    channel: web
    actions:
      - fill: { target: { label: Search }, value: "\${ref}" }
      - expect: { target: { css: "tbody tr:not([hidden])" }, count: 1 }
      - expect: { target: { role: link, within: { role: row, name: "\${ref}" } }, text: Completed }
      - expect: { target: { testId: who }, contains: agent-qa@mba }
      - read: { name: status, target: { role: link, name: Completed } }
      - read: { name: href, target: { role: link, name: Completed }, attribute: href }
      - expect: { target: { text: Daily total }, contains: "1,700.00" }
      - screenshot: filtered table
    extract: { total: "regex:Daily total ([\\\\d,.]+)" }
    assert:
      title: "contains:transactions"
      url: "contains:/txns"
      values.status: Completed
      values.href: "/tx/\${ref}"
`);
    const result = await runFlow(flow, { adapters, env: { user: 'agent-qa' }, secrets: { portal_password: 'pass1234' } });
    assert.equal(result.status, 'passed', JSON.stringify(result.steps.map((s) => [s.id, s.message])));
    const verify = result.steps[1];
    assert.equal(verify?.extracted['total'], '1,700.00');

    const transcript = result.steps[0]?.evidence.find((e) => e.kind === 'transcript')?.content ?? '';
    assert.match(transcript, /✓ 2\. type into label "Username"/);
    assert.match(transcript, /✓ 5\. click button "Log in"/);
    assert.ok(!JSON.stringify(result).includes('pass1234'), 'the password must never appear in results');

    const shots = verify?.evidence.filter((e) => e.kind === 'screenshot') ?? [];
    assert.deepEqual(shots.map((s) => s.label), ['filtered table', 'After the step']);
    assert.ok(shots.every((s) => s.content.startsWith('iVBOR')), 'screenshots are PNG data');
  });

  it('gives every run its own browser session', async () => {
    const flow = flowFrom(`
flow: Session isolation
id: test.web.isolation
steps:
  - id: open
    channel: web
    actions:
      - goto: /txns
      - read: { name: heading, target: { role: heading } }
  - id: login
    channel: web
    actions:
      - goto: /login
      - fill: { target: { label: Username }, value: "\${data.user}" }
      - fill: { target: { label: Password }, value: "\${secrets.portal_password}" }
      - click: { role: button, name: Log in }
      - expect: { target: { testId: who }, contains: "\${data.user}" }
`);
    const result = await runFlowForRows(flow, [{ user: 'first' }, { user: 'second' }], {
      adapters,
      secrets: { portal_password: 'pass1234' },
    });
    assert.equal(result.status, 'passed', JSON.stringify(result.rows.map((r) => r.result.steps.map((s) => s.message))));
    // Row 2 starts logged out even though row 1 logged in: no shared cookies or storage.
    for (const row of result.rows) {
      const heading = row.result.steps[0]?.evidence.find((e) => e.kind === 'transcript')?.content ?? '';
      assert.match(heading, /heading = "Please log in"/);
    }
  });

  it('marks a failed page check as failed, with a screenshot of the page', async () => {
    const flow = flowFrom(`
flow: Wrong status
id: test.web.fail
steps:${LOGIN_STEP}
  - id: verify
    channel: web
    actions:
      - expect: { target: { role: link, within: { role: row, name: TX9E71 } }, text: Completed }
`);
    const result = await runFlow(flow, { adapters, env: { user: 'qa' }, secrets: { portal_password: 'pass1234' } });
    const verify = result.steps[1];
    assert.equal(verify?.status, 'failed');
    assert.match(verify?.message ?? '', /Action 1 \(check link in row "TX9E71"\): Expected link in row "TX9E71" to show "Completed", but it shows "Pending"/);
    assert.ok(verify?.evidence.some((e) => e.kind === 'screenshot' && e.label === 'At failure'));
  });

  it('explains missing, ambiguous and unreachable elements as errors', async () => {
    const quick = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '500ms', screenshots: 'off' }) });
    try {
      const flow = flowFrom(`
flow: Problems
id: test.web.problems
steps:
  - id: open
    channel: web
    actions:
      - goto: /widgets
  - id: missing
    channel: web
    runAlways: true
    actions:
      - click: { role: button, name: Export }
  - id: disabled
    channel: web
    runAlways: true
    actions:
      - click: { role: button, name: Save }
  - id: ambiguous
    channel: web
    runAlways: true
    actions:
      - click: { role: link }
`);
      const result = await runFlow(flow, { adapters: quick });
      const byId = (id: string) => result.steps.find((s) => s.id === id);
      assert.equal(byId('open')?.status, 'passed', byId('open')?.message);
      assert.equal(byId('missing')?.status, 'error');
      assert.match(byId('missing')?.message ?? '', /Could not find button "Export" within 0\.5 s$/);
      assert.match(byId('disabled')?.message ?? '', /Found button "Save", but it was not ready to use \(hidden, disabled or still moving\) within 0\.5 s/);
      assert.match(byId('ambiguous')?.message ?? '', /link matches 2 elements\. Add nth: 0 or within: to pick one/);
      assert.deepEqual(byId('missing')?.evidence.filter((e) => e.kind === 'screenshot'), []);
    } finally {
      await quick.close();
    }
  });

  it('keeps a video and a trace of a run that did not pass, and none of a run that passed (on-failure)', async () => {
    const recording = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '1s', screenshots: 'off', video: 'on-failure', trace: 'on-failure' }) });
    const leftover = async (): Promise<string[]> => (await readdir(tmpdir())).filter((n) => n.startsWith('cw-web-'));
    const before = new Set(await leftover());
    try {
      const passing = await runFlow(flowFrom(`flow: Passes\nid: test.web.rec-pass\nsteps:${LOGIN_STEP}`), { adapters: recording, env: { user: 'qa' }, secrets: { portal_password: 'pass1234' } });
      assert.equal(passing.status, 'passed');
      assert.equal(passing.evidence, undefined);

      const failing = await runFlow(
        flowFrom(`flow: Fails\nid: test.web.rec-fail\nsteps:${LOGIN_STEP}  - id: verify\n    channel: web\n    actions:\n      - expect: { target: { testId: who }, contains: nobody }\n`),
        { adapters: recording, env: { user: 'qa' }, secrets: { portal_password: 'pass1234' } },
      );
      assert.equal(failing.status, 'failed');
      assert.deepEqual(failing.evidence?.map((e) => [e.kind, e.label, e.contentType]), [
        ['video', 'Browser video', 'video/webm'],
        ['trace', 'Playwright trace', 'application/zip'],
      ]);
      const [video, trace] = (failing.evidence ?? []).map((e) => Buffer.from(e.content, 'base64'));
      assert.equal(video?.subarray(0, 4).toString('hex'), '1a45dfa3', 'the video is a WebM file');
      assert.equal(trace?.subarray(0, 2).toString(), 'PK', 'the trace is a zip file');
      assert.ok(!(failing.steps.flatMap((s) => s.evidence).some((e) => e.kind === 'video' || e.kind === 'trace')), 'recordings belong to the run, not a step');
      // Temporary recording folders are removed once the run ends.
      assert.deepEqual((await leftover()).filter((n) => !before.has(n)), []);
    } finally {
      await recording.close();
    }
  });

  it('keeps recordings of passing runs with on, and records nothing by default', async () => {
    const always = createDefaultAdapters({ web: parseWebConfig({ baseUrl, screenshots: 'off', trace: 'on' }) });
    try {
      const result = await runFlow(flowFrom(`flow: Traced\nid: test.web.rec-on\nsteps:${LOGIN_STEP}`), { adapters: always, env: { user: 'qa' }, secrets: { portal_password: 'pass1234' } });
      assert.equal(result.status, 'passed');
      assert.deepEqual(result.evidence?.map((e) => e.kind), ['trace']);
    } finally {
      await always.close();
    }
    const plain = await runFlow(flowFrom(`flow: Plain\nid: test.web.rec-off\nsteps:${LOGIN_STEP}`), { adapters, env: { user: 'qa' }, secrets: { portal_password: 'pass1234' } });
    assert.equal(plain.evidence, undefined);
  });

  it('captures an accessibility snapshot of a page for the AI Author', async () => {
    const web = new WebAdapter(parseWebConfig({ baseUrl }));
    try {
      const snap = await web.snapshot('/login');
      assert.equal(snap.title, 'Agent portal: sign in');
      assert.match(snap.snapshot, /heading "Sign in"/);
      assert.match(snap.snapshot, /textbox "Username"/);
      assert.match(snap.snapshot, /button "Log in"/);
    } finally {
      await web.close();
    }
  });

  it('needs a base URL for relative paths', async () => {
    const noBase = createDefaultAdapters({ web: parseWebConfig({}) });
    try {
      const flow = flowFrom('flow: X\nid: test.web.nobase\nsteps:\n  - id: a\n    channel: web\n    actions:\n      - goto: /login\n');
      const result = await runFlow(flow, { adapters: noBase });
      assert.match(result.steps[0]?.message ?? '', /"\/login" is a relative path\. Set web\.baseUrl/);
    } finally {
      await noBase.close();
    }
  });
});

describe('web settings', () => {
  it('applies defaults and reports mistakes with their location', () => {
    assert.deepEqual(parseWebConfig({}), {
      browser: 'chromium',
      headless: true,
      viewport: { width: 1280, height: 800 },
      actionTimeout: '10s',
      slowMo: 0,
      ignoreHttpsErrors: false,
      screenshots: 'every-step',
      video: 'off',
      trace: 'off',
    });
    assert.throws(() => parseWebConfig({ video: 'always' }), /web\.video:/);
    assert.throws(() => parseWebConfig({ browser: 'safari' }), /^Error: web\.browser:|web\.browser:/);
    assert.throws(() => parseWebConfig({ baseUrl: 'portal' }), /web\.baseUrl: baseUrl must be a full URL/);
    assert.throws(() => parseWebConfig({ headles: true }), /web: .*headles/);
  });
});
