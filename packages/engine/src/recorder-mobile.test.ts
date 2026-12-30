import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { parseFlow, recordedFlowText } from '@chainwright/flow-schema';
import { MobileAdapter, parseMobileConfig, type MobileConfig } from './adapters/mobile.js';
import { AdapterRegistry } from './adapters/registry.js';
import { MobileRecorder, MobileRecordingError, type MobileScreen } from './recorder-mobile.js';
import { runFlow } from './runner.js';
import { agentApp, startAppiumStandIn, type AppiumStandIn } from './testing.js';

describe('the mobile recorder (ADR 0062)', () => {
  let appium: AppiumStandIn;
  let config: MobileConfig;
  before(async () => {
    appium = await startAppiumStandIn(agentApp());
    config = parseMobileConfig({ server: appium.url, app: '/builds/agent.apk', actionTimeout: '1s' }) as MobileConfig;
  });
  after(() => appium.close());

  const pick = (screen: MobileScreen, line: RegExp): number => {
    const c = screen.choices.find((x) => line.test(x.line));
    assert.ok(c, `no element like ${line} in:\n${screen.choices.map((x) => `${x.number}. ${x.line}`).join('\n')}`);
    return c.number;
  };

  it('records what the person picks as mobile steps that pass when run, with typed secrets left out', async () => {
    const r = new MobileRecorder(config);
    await r.start();
    let screen = await r.screen();
    assert.equal(screen.app, 'com.demo.agent');
    assert.deepEqual(
      screen.choices.map((c) => `${c.number}. ${c.line}${c.field ? ' [field]' : ''}`),
      ['1. text "Agent sign-in" (testId title)', '2. textbox "Agent ID" (testId agent) [field]', '3. textbox "PIN" (testId pin) [field]', '4. button "Log in" (testId login, disabled)'],
    );
    assert.equal(await r.type(pick(screen, /Agent ID/), 'A-204'), 'fill hint "Agent ID" with "A-204"');
    screen = await r.screen();
    // The PIN field is a password field: the PIN is not recorded.
    assert.match(await r.type(pick(screen, /PIN/), '4321'), /secrets\.pin/);
    screen = await r.screen();
    await r.tap(pick(screen, /button "Log in"/));
    screen = await r.screen();
    assert.ok(screen.choices.some((c) => /Welcome, A-204/.test(c.line)), 'the app moved on to the home screen');
    await r.swipe('up');
    const recording = await r.finish();
    assert.equal(appium.open(), 0, 'finishing ends the Appium session');

    assert.deepEqual(recording.secrets, ['pin']);
    assert.deepEqual(recording.actions, [
      'launch',
      { fill: { target: { placeholder: 'Agent ID' }, value: 'A-204' } },
      { fill: { target: { placeholder: 'PIN' }, value: '${secrets.pin}' } },
      { tap: { role: 'button', name: 'Log in' } },
      { swipe: 'up' },
    ]);
    const { text } = recordedFlowText({ file: 'agent.flow.yaml', channel: 'mobile', actions: recording.actions, today: '2026-12-30' });
    assert.doesNotMatch(text, /4321/);
    const parsed = parseFlow(text);
    assert.ok(parsed.flow, JSON.stringify(parsed.issues));
    const result = await runFlow(parsed.flow, { secrets: { pin: '4321' }, adapters: new AdapterRegistry().register(new MobileAdapter(config)) });
    assert.equal(result.status, 'passed', result.steps[0]?.message);
  });

  it('says plainly what went wrong, records nothing for it, and goes on', async () => {
    const r = new MobileRecorder(config);
    await r.start();
    await assert.rejects(() => r.tap(1), /Read the screen first/);
    const screen = await r.screen();
    await assert.rejects(() => r.tap(99), /There is no element 99 on the screen; pick a number from 1 to 4/);
    await assert.rejects(() => r.type(1, ''), MobileRecordingError);
    // Elements can be called by name, text, hint or test id instead of their number.
    assert.equal(r.numberOf('log in'), 4);
    assert.equal(r.numberOf('agent'), 2, 'the test id "agent" is exact; "Agent sign-in" only contains it');
    assert.equal(r.numberOf('pin'), 3);
    assert.throws(() => r.numberOf('a'), /"a" could be 1, 2; use the number/);
    assert.throws(() => r.numberOf('Cash out'), /Nothing on the screen is called "Cash out"/);
    // A wrong PIN keeps the person on the sign-in screen; the tap itself still passes and is recorded.
    await r.type(pick(screen, /Agent ID/), 'A-1');
    await r.screen();
    await r.tap(pick(await r.screen(), /Log in/));
    assert.deepEqual((await r.finish()).actions, ['launch', { fill: { target: { placeholder: 'Agent ID' }, value: 'A-1' } }, { tap: { role: 'button', name: 'Log in' } }]);
  });

  it('picks the first of several alike elements by position, and the screen place when nothing readable finds it', async () => {
    const twins = await startAppiumStandIn({
      initial: () => ({}),
      screen: () =>
        '<hierarchy><android.widget.LinearLayout class="android.widget.LinearLayout" displayed="true" bounds="[0,0][1080,1920]">' +
        '<android.widget.Button class="android.widget.Button" text="Save" displayed="true" enabled="true" bounds="[0,0][500,100]" />' +
        '<android.widget.Button class="android.widget.Button" text="Save" displayed="true" enabled="true" bounds="[0,200][500,300]" />' +
        '<android.widget.ImageButton class="android.widget.ImageButton" displayed="true" enabled="true" bounds="[0,400][500,500]" />' +
        '</android.widget.LinearLayout></hierarchy>',
      type: () => undefined,
      tap: () => undefined,
      swipe: () => undefined,
      key: () => undefined,
    }, { appPackage: 'com.demo.twins' });
    try {
      const r = new MobileRecorder(parseMobileConfig({ server: twins.url, app: '/builds/twins.apk', actionTimeout: '1s' }) as MobileConfig);
      await r.start();
      const screen = await r.screen();
      assert.deepEqual(screen.choices.map((c) => c.target), [
        { role: 'button', name: 'Save', nth: 0 },
        { role: 'button', name: 'Save', nth: 1 },
        { xpath: '/hierarchy/android.widget.LinearLayout[1]/android.widget.ImageButton[1]' },
      ]);
      await r.finish();
    } finally {
      await twins.close();
    }
  });
});
