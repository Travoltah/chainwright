import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { EngineError } from '../errors.js';
import { MASK } from '../mask.js';
import { runFlow, runNextStep, startRun, type RunState } from '../runner.js';
import { agentApp, startAppiumStandIn, type AppiumStandIn } from '../testing.js';
import { endRememberedMobileSession, mobileCapabilities, MobileAdapter, parseMobileConfig } from './mobile.js';
import { absoluteXPath, findAll, findOne, nameOf, parseScreen, roleOf, screenTexts } from './mobile-screen.js';
import { AdapterRegistry } from './registry.js';
import type { Healer } from '../heal.js';

const SIGN_IN = agentApp().screen(agentApp().initial());

describe('reading a mobile screen (ADR 0061)', () => {
  const root = parseScreen(SIGN_IN);

  it('reads roles and names the way people describe the elements', () => {
    const login = findOne(root, { role: 'button', name: 'log in' }, 'android');
    assert.equal(roleOf(login, 'android'), 'button');
    assert.equal(nameOf(login, 'android'), 'Log in');
    assert.equal(findOne(root, { placeholder: 'Agent ID' }, 'android').attributes['resource-id'], 'com.demo.agent:id/agent');
    assert.equal(findOne(root, { testId: 'pin' }, 'android').attributes['hint'], 'PIN');
    assert.equal(findAll(root, { role: 'textbox' }, 'android').length, 2);
    assert.equal(findOne(root, { role: 'textbox', nth: 1 }, 'android').attributes['hint'], 'PIN');
    assert.equal(findOne(root, { xpath: '//android.widget.Button[@text="Log in"]' }, 'android').attributes['text'], 'Log in');
    assert.deepEqual(screenTexts(root, 'android'), ['Agent sign-in', 'Log in']);
  });

  it('gives the absolute XPath Appium is asked for', () => {
    const login = findOne(root, { text: 'Log in', exact: true }, 'android');
    assert.equal(absoluteXPath(login), '/hierarchy/android.widget.FrameLayout[1]/android.widget.LinearLayout[1]/android.widget.Button[1]');
  });

  it('says plainly when a target is missing or ambiguous', () => {
    assert.throws(() => findOne(root, { text: 'Cash out' }, 'android'), /^Error: Could not find text "Cash out" on the screen$/);
    assert.throws(() => findOne(root, { role: 'textbox' }, 'android'), /textbox matches 2 elements\. Add nth: 0 or within: to pick one/);
    assert.throws(() => parseScreen('<hierarchy><a></hierarchy>'), /not well formed/);
  });
});

describe('the mobile config and capabilities', () => {
  it('checks the mobile: section in plain words', () => {
    assert.equal(parseMobileConfig(undefined), undefined);
    const bad = (raw: unknown, message: RegExp): void => assert.throws(() => parseMobileConfig(raw), (e: unknown) => e instanceof EngineError && message.test(e.message));
    bad({ server: 'http://user:pw@farm.test/wd/hub', app: 'a.apk' }, /^mobile\.server: Put no user name or password in the server address/);
    bad({ server: 'http://127.0.0.1:4723' }, /^mobile\.app: Name the app/);
    bad({ server: 'http://127.0.0.1:4723', app: 'a.apk', platform: 'ios' }, /^mobile\.platform: iOS is not built yet/);
    bad({ server: 'http://127.0.0.1:4723', app: 'a.apk', username: 'farm' }, /^mobile\.passwordSecret: username and passwordSecret go together/);
    bad({ server: 'http://127.0.0.1:4723', app: 'a.apk', colour: 'red' }, /^mobile: .*colour/i);
  });

  it('asks for UiAutomator2, the app, and passes extra capabilities through with the appium: prefix', () => {
    const config = parseMobileConfig({ server: 'http://127.0.0.1:4723', app: '/builds/agent.apk', device: 'emulator-5554', reset: false, capabilities: { language: 'sw', 'bstack:options': { local: true } } });
    assert.ok(config);
    assert.deepEqual(mobileCapabilities(config), {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:newCommandTimeout': 300,
      'appium:app': '/builds/agent.apk',
      'appium:deviceName': 'emulator-5554',
      'appium:noReset': true,
      'appium:language': 'sw',
      'bstack:options': { local: true },
    });
  });
});

describe('mobile steps against a stand-in Appium server', () => {
  let appium: AppiumStandIn;
  before(async () => {
    appium = await startAppiumStandIn(agentApp());
  });
  after(async () => {
    await appium.close();
  });

  const flowFrom = (yaml: string): Flow => {
    const { flow, issues } = parseFlow(yaml);
    assert.ok(flow, `flow should be valid: ${JSON.stringify(issues)}`);
    return flow;
  };
  const adapters = (extra: Record<string, unknown> = {}, secrets: Record<string, string> = {}): AdapterRegistry =>
    new AdapterRegistry().register(new MobileAdapter(parseMobileConfig({ server: appium.url, app: '/builds/agent.apk', actionTimeout: '1s', ...extra }), secrets));

  it('signs in, reads the balance and scrolls to a statement row, in one session for the run', async () => {
    const flow = flowFrom(`
flow: Agent app
id: test.mobile-agent
steps:
  - id: sign_in
    channel: mobile
    actions:
      - launch
      - fill: { target: { placeholder: Agent ID }, value: "\${data.agent}" }
      - fill: { target: { testId: pin }, value: "\${secrets.pin}" }
      - hideKeyboard
      - expect: { target: { role: button, name: Log in }, enabled: true }
      - tap: { role: button, name: Log in }
      - expect: { target: { label: Balance }, contains: "12,500" }
      - read: { name: balance, target: { testId: balance } }
    extract: { balance: values.balance }
  - id: statement
    channel: mobile
    actions:
      - scroll: { to: { text: "Row 15" } }
      - expect: { target: { text: "Row 15" }, text: "Row 15: KES 1500" }
      - screenshot: statement
    assert: { app: com.demo.agent }
`);
    const opened = appium.capabilities.length;
    const result = await runFlow(flow, { data: { agent: 'A-204' }, secrets: { pin: '4321' }, adapters: adapters() });
    for (const s of result.steps) assert.equal(s.status, 'passed', s.message);
    assert.equal(result.steps[0]?.extracted['balance'], 'KES 12,500');
    assert.equal(appium.capabilities.length - opened, 1, 'one Appium session for the whole run');
    assert.equal(appium.open(), 0, 'the session is ended with the run');
    const transcript = result.steps[0]?.evidence.find((e) => e.kind === 'transcript')?.content ?? '';
    assert.match(transcript, /✓ 6\. tap button "Log in"/);
    assert.ok(!transcript.includes('4321'), 'the PIN is masked');
    assert.ok(transcript.includes(MASK));
    const statement = result.steps[1];
    assert.match(statement?.evidence.find((e) => e.kind === 'transcript')?.content ?? '', /scroll down to text "Row 15" \(2 swipes\)/);
    assert.deepEqual(statement?.evidence.filter((e) => e.kind === 'screenshot').map((e) => e.label), ['statement', 'After the step']);
  });

  it('fails a check with what the screen shows, and stops with an error when an element is missing', async () => {
    const flow = flowFrom(`
flow: Wrong PIN
id: test.mobile-wrong-pin
steps:
  - id: sign_in
    channel: mobile
    actions:
      - fill: { target: { placeholder: Agent ID }, value: A-204 }
      - fill: { target: { testId: pin }, value: "\${secrets.pin}" }
      - tap: { role: button, name: Log in }
      - expect: { target: { testId: problem }, text: Welcome }
`);
    const failed = await runFlow(flow, { secrets: { pin: '0000' }, adapters: adapters() });
    const step = failed.steps[0];
    assert.equal(step?.status, 'failed');
    assert.equal(step?.message, 'Action 4 (expect test id "problem"): expected test id "problem" to read "Welcome", but it reads "Wrong PIN. Try again."');
    assert.ok(step?.evidence.some((e) => e.label === 'Screen at failure (page source)' && e.content.includes('Wrong PIN')));

    const missing = await runFlow(
      flowFrom(`
flow: Missing
id: test.mobile-missing
steps:
  - id: open
    channel: mobile
    actions:
      - tap: { role: button, name: Cash out }
`),
      { adapters: adapters({ actionTimeout: '300ms' }) },
    );
    assert.equal(missing.steps[0]?.status, 'error');
    assert.equal(missing.steps[0]?.message, 'Action 1 (tap button "Cash out"): Could not find button "Cash out" on the screen within 0.3s');
  });

  it('signs in to a device farm with basic auth from a secret, and says what to add without a mobile: section', async () => {
    const flow = flowFrom(`
flow: Farm
id: test.mobile-farm
steps:
  - id: look
    channel: mobile
    actions:
      - expect: { target: { text: Agent sign-in }, visible: true }
`);
    const result = await runFlow(flow, { adapters: adapters({ username: 'farm-user', passwordSecret: 'farm_key' }, { farm_key: 's3cret-key' }) });
    assert.equal(result.steps[0]?.status, 'passed', result.steps[0]?.message);
    assert.equal(appium.authorizations.at(-1), `Basic ${Buffer.from('farm-user:s3cret-key').toString('base64')}`);

    const none = await runFlow(flow, { adapters: new AdapterRegistry().register(new MobileAdapter(undefined)) });
    assert.equal(none.steps[0]?.status, 'error');
    assert.match(none.steps[0]?.message ?? '', /Mobile steps need a mobile: section in the environment, with the Appium server and the app/);
  });

  it('keeps an orchestrated run on one Appium session across workers, ended when the flow finishes', async () => {
    const flow = flowFrom(`
flow: Two workers
id: test.mobile-durable
steps:
  - id: sign_in
    channel: mobile
    actions:
      - fill: { target: { placeholder: Agent ID }, value: A-204 }
      - fill: { target: { testId: pin }, value: "\${secrets.pin}" }
      - tap: { role: button, name: Log in }
  - id: balance
    channel: mobile
    actions:
      - expect: { target: { label: Balance }, contains: "12,500" }
`);
    const config = { server: appium.url, app: '/builds/agent.apk', actionTimeout: '1s' };
    const opened = appium.capabilities.length;
    let state: RunState = startRun(flow);
    for (const id of ['sign_in', 'balance']) {
      // Each step on its own registry, as two activities (or two workers) would, with the state stored as JSON between them.
      const registry = adapters();
      const next = await runNextStep(flow, JSON.parse(JSON.stringify(state)) as RunState, { secrets: { pin: '4321' }, adapters: registry, durableRetries: true });
      await registry.close();
      assert.ok(next);
      assert.equal(next.result.id, id);
      assert.equal(next.result.status, 'passed', next.result.message);
      state = next.state;
      assert.equal(appium.open(), 1, 'the session stays open between steps');
    }
    assert.equal(appium.capabilities.length - opened, 1, 'one Appium session for the run');
    const memory = state.memory?.['mobile'];
    assert.ok(memory?.['session'], 'the session id is in the run memory');
    assert.equal(await endRememberedMobileSession(parseMobileConfig(config), {}, memory), true);
    assert.equal(appium.open(), 0, 'finishing the flow ends the session');
    assert.equal(await endRememberedMobileSession(parseMobileConfig(config), {}, undefined), false);
  });

  it('keeps fingerprints of passing steps, and heals a renamed button: suggest names it, use goes on (ADR 0048)', async () => {
    const flow = flowFrom(`
flow: Agent sign-in
id: test.mobile-heal
steps:
  - id: sign_in
    channel: mobile
    actions:
      - fill: { target: { placeholder: Agent ID }, value: A-204 }
      - fill: { target: { testId: pin }, value: "4321" }
      - tap: { role: button, name: Log in }
      - expect: { target: { label: Balance }, visible: true }
`);
    const first = await runFlow(flow, { adapters: adapters(), fingerprints: true });
    assert.equal(first.status, 'passed', first.steps[0]?.message);
    const stored = first.steps[0]?.fingerprints ?? [];
    assert.deepEqual(stored.map((f) => [f.action, f.type]), [[0, 'fill'], [1, 'fill'], [2, 'tap']], 'tap and fill are fingerprinted, expect is not');
    const button = stored[2];
    assert.equal(button?.role, 'button');
    assert.equal(button?.name, 'Log in');
    assert.equal(button?.tag, 'android.widget.Button');
    assert.equal(button?.attributes['data-testid'], 'login');
    assert.deepEqual(button?.box, { x: 40 / 1080, y: 600 / 1920, width: 1000 / 1080, height: 100 / 1920 });
    assert.equal(button?.page.path, 'com.demo.agent');
    assert.equal(stored[0]?.attributes['placeholder'], 'Agent ID');

    const asked: unknown[] = [];
    const healer: Healer = {
      fingerprint: async (place) => {
        asked.push(place);
        return stored.find((f) => f.action === place.action);
      },
    };
    const renamed = await startAppiumStandIn(agentApp({ login: 'Sign in' }));
    try {
      const onRenamed = (): AdapterRegistry =>
        new AdapterRegistry().register(new MobileAdapter(parseMobileConfig({ server: renamed.url, app: '/builds/agent.apk', actionTimeout: '1s' })));
      const suggested = await runFlow(flow, { adapters: onRenamed(), healer, file: 'sign-in.flow.yaml' });
      const step = suggested.steps[0];
      assert.equal(step?.status, 'error', 'suggest only proposes: the step still ends in error');
      assert.deepEqual(asked, [{ file: 'sign-in.flow.yaml', stepId: 'sign_in', action: 2 }]);
      assert.match(step?.message ?? '', /^Action 3 \(tap button "Log in"\): Could not find button "Log in" on the screen within 1s\. It is probably button "Sign in" now \(match 0\.\d+\); the proposed fix is kept with this run$/);
      assert.deepEqual(step?.heal?.from, { role: 'button', name: 'Log in' });
      assert.deepEqual(step?.heal?.candidate?.target, { role: 'button', name: 'Sign in' });
      assert.ok(step?.heal?.candidate?.evidence.includes('same test id "login"'), step?.heal?.candidate?.evidence.join('; '));
      assert.equal(step?.heal?.used, undefined);

      const used = await runFlow(flow, { adapters: onRenamed(), healer, heal: 'use', file: 'sign-in.flow.yaml', fingerprints: true });
      const healed = used.steps[0];
      assert.equal(healed?.status, 'passed', healed?.message);
      assert.equal(healed?.heal?.used, true);
      assert.deepEqual(healed?.heal?.candidate?.target, { role: 'button', name: 'Sign in' });
      assert.match(healed?.evidence.find((e) => e.kind === 'transcript')?.content ?? '', /✓ 3\. tap button "Sign in" \(healed from button "Log in", match 0\.\d+\)/);
      assert.deepEqual(healed?.fingerprints?.map((f) => f.action), [0, 1], 'a healed element is not fingerprinted until the fix is reviewed');

      const off = await runFlow(flow, { adapters: onRenamed(), healer, heal: 'off', file: 'sign-in.flow.yaml' });
      assert.equal(off.steps[0]?.heal, undefined);
      assert.equal(off.steps[0]?.message, 'Action 3 (tap button "Log in"): Could not find button "Log in" on the screen within 1s');
    } finally {
      await renamed.close();
    }
  });

  it('says plainly when the Appium server cannot be reached', async () => {
    const flow = flowFrom(`
flow: Down
id: test.mobile-down
steps:
  - id: look
    channel: mobile
    actions:
      - launch
`);
    const registry = new AdapterRegistry().register(new MobileAdapter(parseMobileConfig({ server: 'http://127.0.0.1:9', app: 'a.apk' })));
    const result = await runFlow(flow, { adapters: registry });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /Could not start the app on the Appium server: Could not reach the Appium server at http:\/\/127\.0\.0\.1:9 .*Start it \(appium\), or check mobile\.server\./);
  });
});
