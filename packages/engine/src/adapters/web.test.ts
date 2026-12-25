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
import { toJUnitXml } from '../report/junit.js';
import type { Healer } from '../heal.js';
import { createDefaultAdapters, type AdapterRegistry } from './registry.js';
import type { ElementFingerprint } from './types.js';
import { parseWebConfig, WebAdapter } from './web.js';

const browserInstalled = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const signIn = (button: string, extra = ''): string => `<!doctype html><title>Agent portal</title>
    <h1>Agent sign-in</h1>${extra}
    <form aria-label="Agent login" onsubmit="event.preventDefault(); document.getElementById('done').textContent = 'Signed in'">
      <label>Agent ID <input name="agent"></label>
      <button type="submit">${button}</button>
    </form>
    <p id="done"></p>`;

const PAGES: Record<string, string> = {
  '/sign-in': signIn('Log in'),
  '/sign-in-renamed': signIn('Sign in', '<button type="button">Help</button>'),
  // "Log in" reworded to "Continue", next to a new "Cancel": rules alone cannot tell which one it became.
  '/sign-in-reworded': signIn('Cancel</button><button type="submit">Continue'),
  '/settings': `<!doctype html><title>Settings</title><h1>Settings</h1>
    <form aria-label="Profile"><label>Display name <input name="display"></label><button type="button">Delete account</button></form>`,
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

  it('records the fingerprint of each element a passing action used, only when the run asks (ADR 0048)', async () => {
    const flow = flowFrom(`
flow: Fingerprints
id: test.web.fingerprints
steps:${LOGIN_STEP}
  - id: open
    channel: web
    actions:
      - read: { name: status, target: { role: link, within: { role: row, name: TX9F2K } } }
      - expect: { target: { testId: who }, contains: qa }
  - id: wrong
    channel: web
    actions:
      - click: { role: link, name: Pending }
      - expect: { target: { role: heading }, text: Never shown }
`);
    const options = { adapters, env: { user: 'qa' }, secrets: { portal_password: 'pass1234' } };
    const result = await runFlow(flow, { ...options, fingerprints: true });
    const [login, open, wrong] = result.steps;
    assert.equal(login?.status, 'passed', login?.message);

    // goto and waitFor have no element to heal; the four other actions each have a fingerprint, in order.
    const prints = login?.fingerprints ?? [];
    assert.deepEqual(prints.map((f) => [f.action, f.type]), [[1, 'fill'], [2, 'fill'], [3, 'select'], [4, 'click']]);
    const [user, password, , button] = prints;
    assert.deepEqual(user?.target, { label: 'Username' });
    assert.equal(user?.role, 'textbox');
    assert.equal(user?.name, 'Username');
    assert.equal(user?.tag, 'input');
    assert.deepEqual(user?.attributes, { name: 'u' });
    assert.deepEqual(user?.labels, ['Username', 'Sign in']);
    assert.deepEqual(user?.ancestors, ['form']);
    assert.deepEqual(user?.page, { path: '/login', title: 'Agent portal: sign in' });
    assert.deepEqual(password?.attributes, { name: 'p', type: 'password' });
    assert.equal(password?.index, 0, 'the first password field on the page');
    assert.equal(button?.role, 'button');
    assert.equal(button?.name, 'Log in');
    assert.equal(button?.text, 'Log in');
    assert.deepEqual(button?.attributes, { type: 'submit' });
    assert.ok(button?.box && button.box.width > 0 && button.box.x >= 0 && button.box.x < 1, JSON.stringify(button?.box));
    assert.ok(button?.picture?.startsWith('iVBOR'), 'the element picture is a PNG');
    assert.ok(!JSON.stringify(result).includes('pass1234'), 'a typed value is never part of a fingerprint');

    const status = open?.fingerprints?.[0];
    assert.equal(open?.fingerprints?.length, 1, 'expect never gets a fingerprint');
    assert.equal(status?.role, 'link');
    assert.equal(status?.name, 'Completed');
    assert.deepEqual(status?.attributes, { href: '/tx/TX9F2K' });
    assert.deepEqual(status?.ancestors, ['table']);
    assert.equal(status?.page.path, '/txns');

    assert.equal(wrong?.status, 'failed');
    assert.equal(wrong?.fingerprints, undefined, 'a step that did not pass keeps no fingerprints');

    const plain = await runFlow(flow, options);
    assert.ok(plain.steps.every((s) => s.fingerprints === undefined), 'nothing is recorded unless the run asks');
  });

  it('names the element a missing target most likely is now, and nothing on an unrelated page (ADR 0048)', async () => {
    const flow = flowFrom(`
flow: Agent sign-in
id: test.web.heal
steps:
  - id: sign_in
    channel: web
    actions:
      - goto: \${env.page}
      - fill: { target: { label: Agent ID }, value: "40211" }
      - click: { role: button, name: Log in }
`);
    const quick = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '1s' }) });
    try {
      const first = await runFlow(flow, { adapters: quick, env: { page: '/sign-in' }, fingerprints: true });
      assert.equal(first.status, 'passed', first.steps[0]?.message);
      const stored = first.steps[0]?.fingerprints ?? [];
      const asked: unknown[] = [];
      const healer: Healer = {
        fingerprint: async (place) => {
          asked.push(place);
          return stored.find((f: ElementFingerprint) => f.action === place.action);
        },
      };

      const renamed = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-renamed' }, healer, file: 'sign-in.flow.yaml' });
      const step = renamed.steps[0];
      assert.equal(step?.status, 'error', 'suggest only proposes: the step still ends in error');
      assert.deepEqual(asked, [{ file: 'sign-in.flow.yaml', stepId: 'sign_in', action: 2 }]);
      assert.match(step?.message ?? '', /^Action 3 \(click button "Log in"\): Could not find button "Log in" within 1 s\. It is probably button "Sign in" now \(match 0\.\d+\); the proposed fix is kept with this run$/);
      const heal = step?.heal;
      assert.deepEqual(heal?.from, { role: 'button', name: 'Log in' });
      assert.deepEqual(heal?.candidate?.target, { role: 'button', name: 'Sign in' });
      assert.ok((heal?.candidate?.score ?? 0) >= 0.8, JSON.stringify(heal));
      assert.ok(heal?.candidate?.evidence.includes('inside the same form "Agent login"'), heal?.candidate?.evidence.join('; '));
      assert.equal(heal?.best[0]?.description, 'button "Sign in"');
      assert.equal(heal?.best[1]?.description, 'button "Help"', 'the other button was compared and scored lower');
      assert.ok(step?.evidence.some((e) => e.kind === 'screenshot' && e.label === 'Likely fix outlined'));

      const unrelated = await runFlow(flow, { adapters: quick, env: { page: '/settings' }, healer, file: 'sign-in.flow.yaml' });
      const other = unrelated.steps[0];
      assert.equal(other?.status, 'error');
      assert.match(other?.message ?? '', /Could not find label "Agent ID" within 1 s$/, 'no likely fix is named');
      assert.equal(other?.heal?.candidate, undefined);
      assert.match(other?.heal?.reason ?? '', /^Nothing on the page is close enough to textbox "Agent ID"/);

      // Reworded: rules alone find no candidate; comparing names by meaning (12.3c) finds "Continue".
      const byRules = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-reworded' }, healer, file: 'sign-in.flow.yaml' });
      assert.equal(byRules.steps[0]?.heal?.candidate, undefined, JSON.stringify(byRules.steps[0]?.heal));
      const compared: string[][] = [];
      const meaning: Healer = {
        ...healer,
        similarity: async (place, fp, names) => {
          assert.deepEqual(place, { file: 'sign-in.flow.yaml', stepId: 'sign_in', action: 2 });
          assert.equal(fp.name, 'Log in');
          compared.push([...names]);
          return names.map((n) => (n === 'Continue' ? 0.9 : 0.2));
        },
      };
      const reworded = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-reworded' }, healer: meaning, file: 'sign-in.flow.yaml' });
      const found = reworded.steps[0]?.heal;
      assert.deepEqual(found?.candidate?.target, { role: 'button', name: 'Continue' }, JSON.stringify(found));
      assert.ok(found?.candidate?.evidence.includes('name "Continue" vs "Log in": 0.9 by meaning'), found?.candidate?.evidence.join('; '));
      assert.deepEqual(compared.map((names) => [...names].sort()), [['Cancel', 'Continue']]);
      // A healer without an embedding model (no embed: section) gives the same result as rules alone.
      const noModel = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-reworded' }, healer: { ...healer, similarity: async () => undefined }, file: 'sign-in.flow.yaml' });
      assert.deepEqual(noModel.steps[0]?.heal, byRules.steps[0]?.heal);
      const failing = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-reworded' }, healer: { ...healer, similarity: () => Promise.reject(new Error('gateway down')) }, file: 'sign-in.flow.yaml' });
      assert.deepEqual(failing.steps[0]?.heal, byRules.steps[0]?.heal, 'a failing embedding call changes nothing');

      const off = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '1s', heal: 'off' }) });
      try {
        const plain = await runFlow(flow, { adapters: off, env: { page: '/sign-in-renamed' }, healer, file: 'sign-in.flow.yaml' });
        assert.equal(plain.steps[0]?.heal, undefined, 'web.heal: off does not look');
      } finally {
        await off.close();
      }
    } finally {
      await quick.close();
    }
  });

  it('with heal: use, goes on with the likely element, marks the step healed and keeps the new target for the flow run (ADR 0048)', async () => {
    const flow = flowFrom(`
flow: Agent sign-in twice
id: test.web.heal-use
steps:
  - id: sign_in
    channel: web
    actions:
      - goto: \${env.page}
      - fill: { target: { label: Agent ID }, value: "40211" }
      - click: { role: button, name: Log in }
      - expect: { target: { text: Signed in }, visible: true }
  - id: again
    channel: web
    actions:
      - click: { role: button, name: Log in }
`);
    const quick = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '1s' }) });
    try {
      const first = await runFlow(flow, { adapters: quick, env: { page: '/sign-in' }, fingerprints: true });
      assert.equal(first.status, 'passed', first.steps[0]?.message);
      const stored = [...(first.steps[0]?.fingerprints ?? []), ...(first.steps[1]?.fingerprints ?? [])];
      const healer: Healer = { fingerprint: async (place) => (place.stepId === 'sign_in' ? stored.find((f) => f.action === place.action) : undefined) };

      // The run option wins over the environment's web.heal (suggest here).
      const healed = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-renamed' }, healer, file: 'sign-in.flow.yaml', heal: 'use', fingerprints: true });
      assert.equal(healed.status, 'passed', healed.steps.map((s) => s.message).join(' | '));
      const [step, again] = healed.steps;
      assert.equal(step?.status, 'passed');
      assert.equal(step?.heal?.used, true);
      assert.equal(step?.heal?.carried, undefined);
      assert.deepEqual(step?.heal?.from, { role: 'button', name: 'Log in' });
      assert.deepEqual(step?.heal?.candidate?.target, { role: 'button', name: 'Sign in' });
      const actions = step?.evidence.find((e) => e.kind === 'transcript')?.content ?? '';
      assert.match(actions, /✓ 3\. click button "Sign in" \(healed from button "Log in", match 0\.\d+\)/);
      assert.ok(step?.evidence.some((e) => e.kind === 'screenshot' && e.label === 'Likely fix outlined'));
      assert.deepEqual(step?.fingerprints?.map((f) => f.action), [1], 'the healed element does not replace the stored one');
      // The second step names the old target too, and uses the new one without looking again.
      assert.equal(again?.status, 'passed', again?.message);
      assert.equal(again?.heal?.carried, true);
      assert.deepEqual(again?.heal?.candidate?.target, { role: 'button', name: 'Sign in' });
      assert.match(again?.evidence.find((e) => e.kind === 'transcript')?.content ?? '', /healed earlier from button "Log in"/);

      const xml = toJUnitXml(healed);
      assert.match(xml, /<property name="healed" value="Action 3: button &quot;Log in&quot; was missing; used button &quot;Sign in&quot; instead \(match 0\.\d+\)"\/>/);
      assert.match(xml, /<system-out>Healed\. Action 1: button &quot;Log in&quot; was missing; used button &quot;Sign in&quot; instead \(healed earlier in this run\)<\/system-out>/);

      // A heal never carries over to the next run: without the option, the same page fails again.
      const next = await runFlow(flow, { adapters: quick, env: { page: '/sign-in-renamed' }, healer, file: 'sign-in.flow.yaml' });
      assert.equal(next.status, 'failed');
      assert.equal(next.steps[0]?.status, 'error');
      assert.equal(next.steps[0]?.heal?.used, undefined);

      // heal: off as the run option does not look, even where the environment says use.
      const useEnv = createDefaultAdapters({ web: parseWebConfig({ baseUrl, actionTimeout: '1s', heal: 'use' }) });
      try {
        const byEnv = await runFlow(flow, { adapters: useEnv, env: { page: '/sign-in-renamed' }, healer, file: 'sign-in.flow.yaml' });
        assert.equal(byEnv.status, 'passed', 'web.heal: use in the environment heals too');
        const off = await runFlow(flow, { adapters: useEnv, env: { page: '/sign-in-renamed' }, healer, file: 'sign-in.flow.yaml', heal: 'off' });
        assert.equal(off.status, 'failed');
        assert.equal(off.steps[0]?.heal, undefined);
      } finally {
        await useEnv.close();
      }
    } finally {
      await quick.close();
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
      heal: 'suggest',
    });
    assert.throws(() => parseWebConfig({ video: 'always' }), /web\.video:/);
    assert.equal(parseWebConfig({ heal: 'use' }).heal, 'use');
    assert.throws(() => parseWebConfig({ heal: 'always' }), /web\.heal:/);
    assert.throws(() => parseWebConfig({ browser: 'safari' }), /^Error: web\.browser:|web\.browser:/);
    assert.throws(() => parseWebConfig({ baseUrl: 'portal' }), /web\.baseUrl: baseUrl must be a full URL/);
    assert.throws(() => parseWebConfig({ headles: true }), /web: .*headles/);
  });
});
