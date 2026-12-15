/**
 * The Author's explorer (build plan slice 6.8, ADR 0039) against a small local site: log in, land on a home page,
 * follow a link. Needs Playwright's Chromium; skipped without it.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { chromiumInstalled, parseWebConfig } from './adapters/web.js';
import { parseUssdConfig } from './adapters/ussd.js';
import { FlowExplorer } from './explorer.js';

const browserInstalled = await chromiumInstalled();

const PAGES: Record<string, string> = {
  '/login':
    '<!doctype html><title>Sign in</title><form action="/home"><label>Username <input name="user"></label>' +
    '<label>Password <input name="pw" type="password"></label><button>Log in</button></form>',
  '/home':
    '<!doctype html><title>Home</title><h1>Welcome</h1><p id="who"></p><a href="/transfer">Send money</a>' +
    '<script>const q = new URLSearchParams(location.search); document.getElementById("who").textContent = "Signed in as " + q.get("user") + " with " + q.get("pw");</script>',
  '/transfer': '<!doctype html><title>Transfer</title><h1>Send money</h1><label>Amount <input name="amount"></label>',
};

// A space and an @: the address carries it form-encoded (hunter2+s%40cret), and both forms must be masked.
const SECRET = 'hunter2 s@cret';

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const login = `
  - id: login
    channel: web
    actions:
      - goto: /login
      - fill: { target: { label: Username }, value: "\${env.user}" }
      - fill: { target: { label: Password }, value: "\${secrets.portal_pw}" }
      - click: { role: button, name: Log in }
      - waitFor: { role: heading, name: Welcome }
`;

const flowWith = (steps: string): Flow => flowFrom(`flow: Send money\nid: test.explore\nsteps:${steps}`);

describe('the Author explorer (browser)', { skip: browserInstalled ? false : 'Chromium is not installed' }, () => {
  let server: Server;
  let baseUrl = '';
  before(async () => {
    server = createServer((req, res) => {
      const html = PAGES[(req.url ?? '').split('?')[0] ?? ''];
      res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' });
      res.end(html ?? '<h1>Not found</h1>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const explorer = (): FlowExplorer =>
    new FlowExplorer({ web: parseWebConfig({ baseUrl, actionTimeout: '2s' }), env: { user: 'agent-7' }, secrets: { portal_pw: SECRET } });

  it('runs the earlier steps once each and shows the page every later step starts on, secrets masked', async () => {
    const x = explorer();
    try {
      const first = flowWith(`${login}
  - id: open_transfer
    channel: web
    intent: Open the Send money page
  - id: amount
    channel: web
    intent: Enter 100 as the amount
`);
      const home = await x.pageBefore(first, 'open_transfer');
      assert.equal(home.stopped, undefined);
      assert.deepEqual(home.replayed, ['login']);
      assert.match(home.page?.url ?? '', /\/home\?/);
      assert.equal(home.page?.title, 'Home');
      assert.match(home.page?.snapshot ?? '', /heading "Welcome"/);
      assert.match(home.page?.snapshot ?? '', /Signed in as agent-7 with ••••/);
      assert.ok(!JSON.stringify(home).includes(SECRET), 'the secret is never shown to the Author');
      assert.ok(!JSON.stringify(home).includes('hunter2+s%40cret'), 'nor its form-encoded address form');
      assert.match(home.page?.url ?? '', /pw=••••/);

      // The Author has now filled in open_transfer; the explorer runs it (only it) to reach the next page.
      const second = flowWith(`${login}
  - id: open_transfer
    channel: web
    intent: Open the Send money page
    actions:
      - click: { role: link, name: Send money }
  - id: amount
    channel: web
    intent: Enter 100 as the amount
`);
      const transfer = await x.pageBefore(second, 'amount');
      assert.deepEqual(transfer.replayed, ['open_transfer']);
      assert.match(transfer.page?.url ?? '', /\/transfer$/);
      assert.match(transfer.page?.snapshot ?? '', /textbox "Amount"/);
    } finally {
      await x.close();
    }
  });

  it('shows the start page (web.baseUrl) before the first browser step, and nothing without a base URL', async () => {
    const flow = flowWith(`
  - id: start
    channel: web
    intent: Open the login page
`);
    const x = new FlowExplorer({ web: parseWebConfig({ baseUrl: `${baseUrl}/login`, actionTimeout: '2s' }) });
    try {
      const found = await x.pageBefore(flow, 'start');
      assert.equal(found.start, true);
      assert.deepEqual(found.replayed, []);
      assert.equal(found.page?.url, `${baseUrl}/login`);
      assert.match(found.page?.snapshot ?? '', /button "Log in"/);
    } finally {
      await x.close();
    }
    const none = new FlowExplorer({ web: parseWebConfig({ actionTimeout: '2s' }) });
    try {
      assert.deepEqual(await none.pageBefore(flow, 'start'), { replayed: [] });
    } finally {
      await none.close();
    }
  });

  it('stops for good at a step without channel details, or one that fails, saying which', async () => {
    const x = explorer();
    try {
      const flow = flowWith(`
  - id: unknown
    channel: web
    intent: Do something not written yet
  - id: later
    channel: web
    intent: Then this
  - id: last
    channel: web
    intent: And this
`);
      const stopped = await x.pageBefore(flow, 'later');
      assert.deepEqual(stopped.replayed, []);
      assert.match(stopped.stopped ?? '', /Step "unknown" has no channel details yet/);
      assert.equal((await x.pageBefore(flow, 'last')).stopped, stopped.stopped);
    } finally {
      await x.close();
    }

    const y = explorer();
    try {
      const flow = flowWith(`
  - id: broken
    channel: web
    actions:
      - goto: /login
      - click: { role: button, name: Does not exist }
  - id: next
    channel: web
    intent: Carry on
`);
      const failed = await y.pageBefore(flow, 'next');
      assert.deepEqual(failed.replayed, ['broken']);
      assert.match(failed.stopped ?? '', /Step "broken" (failed|did not run) while exploring/);
      assert.equal(failed.page, undefined);
    } finally {
      await y.close();
    }
  });

  it('refuses a step that is not in the flow', async () => {
    const x = explorer();
    try {
      await assert.rejects(x.pageBefore(flowWith(login), 'missing'), /No step with id "missing"/);
    } finally {
      await x.close();
    }
  });
});

describe('FlowExplorer.ussdMenu (build plan 8.4b)', () => {
  let server: Server;
  let url = '';
  const seen: URLSearchParams[] = [];

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push(new URLSearchParams(body));
        res.writeHead(200, { 'content-type': 'text/plain' }).end('CON Welcome, agent s3cret-code\n1. Balance\n2. Withdraw');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ussd`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const explorer = (ussd: Record<string, unknown> | undefined): FlowExplorer =>
    new FlowExplorer({ web: parseWebConfig({}), ussd: parseUssdConfig(ussd), secrets: { code: 's3cret-code' } });

  it('dials once without replying and returns the first screen with secrets masked', async () => {
    const e = explorer({ url, serviceCode: '*123#', msisdn: '254700000001' });
    try {
      const found = await e.ussdMenu();
      assert.deepEqual(found, { menu: { serviceCode: '*123#', screen: 'Welcome, agent ••••\n1. Balance\n2. Withdraw' } });
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.get('text'), '');
      assert.match(seen[0]?.get('sessionId') ?? '', /^cw-explore-/);
      assert.equal((await e.ussdMenu('*456#')).menu?.serviceCode, '*456#', "the step's own code wins");
    } finally {
      await e.close();
    }
  });

  it('says why when the environment names no USSD application, code or phone number', async () => {
    assert.match((await explorer(undefined).ussdMenu()).reason ?? '', /no ussd: section/);
    assert.match((await explorer({ url, msisdn: '254700000001' }).ussdMenu()).reason ?? '', /No code to dial/);
    assert.match((await explorer({ url, serviceCode: '*123#' }).ussdMenu()).reason ?? '', /no ussd\.msisdn/);
  });
});
