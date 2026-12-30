import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isCompiled, parseFlow, type Flow } from '@chainwright/flow-schema';
import { authorFlow, mergeProposal } from './author.js';
import type { CompileRequest, CompileResult, StepCompiler } from './compiler.js';
import { SYSTEM_PROMPT } from './prompt.js';

/** A compiler that answers from a script and records what it was asked. */
class ScriptedCompiler implements StepCompiler {
  readonly model = 'scripted-model';
  readonly requests: CompileRequest[] = [];
  constructor(private readonly answers: Partial<CompileResult>[]) {}
  async compile(request: CompileRequest): Promise<CompileResult> {
    this.requests.push(request);
    const next = this.answers.shift();
    if (!next) throw new Error('No scripted answer left');
    return { status: 'compiled', stepYaml: '', questions: [], notes: '', confidence: 0.8, model: this.model, ...next };
  }
}

const FLOW = `# Cash-out check, owned by the payments QA team
flow: Agent cash-out
id: payments.cash-out
context:
  amount: 500
steps:
  - id: create
    channel: api
    request: { method: POST, url: "\${env.api}/cashout", body: { amount: "\${amount}" } }
    extract: { txnRef: body.ref }

  # Portal check: agent ops asked for this
  - id: portal
    channel: web
    intent: >
      Log in to the agent portal as \${env.portalUser} and confirm \${create.txnRef}
      shows as Completed.
    assert:
      title: "contains:Portal"

  - id: receipt
    channel: sms
    intent: Wait for the SMS receipt with the reference
`;

const PORTAL_YAML = `actions:
  - goto: /login
  - fill: { target: { label: Username }, value: "\${env.portalUser}" }
  - fill: { target: { label: Password }, value: "\${secrets.portal_password}" }
  - click: { role: button, name: Log in }
  - expect: { target: { role: cell, name: Completed, within: { role: row, name: "\${create.txnRef}" } }, visible: true }
`;

describe('authorFlow', () => {
  it('compiles intent-only steps, keeps comments and writes a review note', async () => {
    const compiler = new ScriptedCompiler([
      { stepYaml: PORTAL_YAML, notes: 'Introduced secrets.portal_password.', confidence: 0.55 },
      { stepYaml: 'waitFor: { to: "${data.msisdn}", contains: "${create.txnRef}", timeout: 60s }', confidence: 0.9 },
    ]);
    const out = await authorFlow(FLOW, {
      compiler,
      available: { envKeys: ['portalUser', 'api'], dataColumns: ['msisdn'] },
      now: () => new Date('2026-11-25T10:00:00Z'),
    });

    assert.deepEqual(
      out.results.map((r) => [r.id, r.status]),
      [
        ['portal', 'compiled'],
        ['receipt', 'compiled'],
      ],
    );
    assert.ok(out.changed);
    assert.match(out.source, /^# Cash-out check, owned by the payments QA team/);
    assert.match(out.source, /# Portal check: agent ops asked for this\n\s+# Compiled from the intent by Chainwright Author \(scripted-model\) on 2026-11-25, confidence 0\.55\.\n\s+# Review it before relying on it\.\n\s+- id: portal/);
    // The tester's intent and existing assert are kept, actions are added.
    const { flow, issues } = parseFlow(out.source);
    assert.ok(flow, JSON.stringify(issues));
    const portal = flow.steps[1];
    assert.equal(portal?.channel === 'web' && portal.actions?.length, 5);
    assert.match(portal?.intent ?? '', /Log in to the agent portal/);
    assert.deepEqual(portal?.assert, { title: 'contains:Portal' });
    assert.equal(out.results[0]?.notes, 'Introduced secrets.portal_password.');
  });

  it('tells the model which values exist, and marks page content as untrusted data', async () => {
    const compiler = new ScriptedCompiler([{ stepYaml: PORTAL_YAML }]);
    await authorFlow(FLOW, {
      compiler,
      stepIds: ['portal'],
      available: { envKeys: ['portalUser'], secretNames: ['core_token'], connections: ['wallets', 'core'] },
      grounding: { portal: { page: { url: 'https://portal.test/login', title: 'Sign in', snapshot: '- textbox "Username"\n- button "Log in"' } } },
    });
    const prompt = compiler.requests[0]?.userText ?? '';
    assert.match(prompt, /env: env\.portalUser/);
    assert.match(prompt, /secrets: secrets\.core_token/);
    assert.match(prompt, /database connections: core, wallets \(database steps name one with connection:/);
    assert.match(prompt, /context: amount = 500/);
    assert.match(prompt, /- create \[API\] "".*saves: txnRef/);
    assert.match(prompt, /Later steps \(context only/);
    assert.match(prompt, /<page_snapshot url="https:\/\/portal\.test\/login" title="Sign in">\n- textbox "Username"/);
    assert.match(prompt, /existing assert \(kept\): \{"title":"contains:Portal"\}/);
  });

  it('sends validation errors back and accepts the corrected step', async () => {
    const compiler = new ScriptedCompiler([
      { stepYaml: 'actions:\n  - click: { role: buton, name: Log in }\n' },
      { stepYaml: 'actions:\n  - click: { role: button, name: Log in }\n' },
    ]);
    const out = await authorFlow(FLOW, { compiler, stepIds: ['portal'] });
    assert.equal(out.results[0]?.status, 'compiled');
    assert.equal(out.results[0]?.attempts, 2);
    const retry = compiler.requests[1]?.retry;
    assert.ok(retry);
    assert.match(retry.feedback, /"buton" is not a known role/);
    assert.equal(retry.previous.stepYaml, 'actions:\n  - click: { role: buton, name: Log in }\n');
  });

  it('gives up after the allowed attempts and leaves the file unchanged', async () => {
    const compiler = new ScriptedCompiler([
      { stepYaml: 'actions:\n  - goto: "${receipt.message}"\n' },
      { stepYaml: 'actions:\n  - goto: "${nobody.url}"\n' },
    ]);
    const out = await authorFlow(FLOW, { compiler, stepIds: ['portal'] });
    assert.equal(out.results[0]?.status, 'failed');
    assert.equal(out.changed, false);
    assert.equal(out.source, FLOW);
    assert.match(out.results[0]?.errors.join(' ') ?? '', /Unknown name "nobody"/);
    assert.match(compiler.requests[1]?.retry?.feedback ?? '', /runs after this step/);
  });

  it('passes questions through instead of guessing', async () => {
    const compiler = new ScriptedCompiler([
      { status: 'needs_info', questions: ['Which portal user should log in?'], notes: 'portalUser is not listed.' },
    ]);
    const out = await authorFlow(FLOW, { compiler, stepIds: ['portal'] });
    assert.equal(out.results[0]?.status, 'needs_info');
    assert.deepEqual(out.results[0]?.questions, ['Which portal user should log in?']);
    assert.equal(out.changed, false);
  });

  it('reports a model error as a failed step', async () => {
    const compiler: StepCompiler = {
      model: 'broken',
      compile: async () => {
        throw new Error('No Claude API credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.');
      },
    };
    const out = await authorFlow(FLOW, { compiler, stepIds: ['portal'] });
    assert.equal(out.results[0]?.status, 'failed');
    assert.match(out.results[0]?.errors[0] ?? '', /ANTHROPIC_API_KEY/);
  });

  it('refuses unknown step ids and broken flows', async () => {
    const compiler = new ScriptedCompiler([]);
    await assert.rejects(authorFlow(FLOW, { compiler, stepIds: ['nope'] }), /No step with id "nope"/);
    await assert.rejects(authorFlow('flow: X\nid: x\nsteps: []\n', { compiler }), /fix them first/);
  });
});

describe('mergeProposal', () => {
  const original = parseFlow(FLOW).flow?.steps[1];
  it('keeps identity, intent and existing checks; inherits timing settings', () => {
    assert.ok(original);
    const merged = mergeProposal(
      { ...original, timeout: '20s' },
      'id: hacked\nchannel: api\nintent: changed\nactions:\n  - goto: /\nassert:\n  url: "contains:/"\n  title: other\n',
    );
    assert.equal(merged['id'], 'portal');
    assert.equal(merged['channel'], 'web');
    assert.match(String(merged['intent']), /Log in/);
    assert.equal(merged['timeout'], '20s');
    assert.deepEqual(merged['assert'], { url: 'contains:/', title: 'contains:Portal' });
  });
  it('rejects answers that are not a mapping', () => {
    assert.ok(original);
    assert.throws(() => mergeProposal(original, '- just\n- a list\n'), /must be a YAML mapping/);
    assert.throws(() => mergeProposal(original, 'a: [1'), /not valid YAML/);
  });
});

describe('authorFlow with an explorer (ADR 0039)', () => {
  it("writes the first web step against the explorer's start page, unless a page was given", async () => {
    const start = { url: 'https://bank.test/login', title: 'Sign in', snapshot: '- button "Log in"' };
    const explorer = { pageBefore: async () => ({ replayed: [], start: true, page: start }) };
    const flow = `flow: Log in
id: web.login
steps:
  - id: open
    channel: web
    intent: Log in
`;
    const compiler = new ScriptedCompiler([{ stepYaml: 'actions: [{ click: { role: button, name: Log in } }]' }]);
    const out = await authorFlow(flow, { compiler, explorer });
    assert.equal(out.results[0]?.grounding, 'No earlier step opened a page, so it was written against the start page, https://bank.test/login.');
    const prompt = compiler.requests[0]?.userText ?? '';
    assert.match(prompt, /This is the page the step starts on: no earlier step opened a page, so this is the environment's start page/);
    assert.match(prompt, /<page_snapshot url="https:\/\/bank\.test\/login" title="Sign in">/);

    const given = new ScriptedCompiler([{ stepYaml: 'actions: [{ goto: /home }]' }]);
    const again = await authorFlow(flow, {
      compiler: given,
      explorer,
      grounding: { '*': { page: { url: 'https://bank.test/home', title: 'Home', snapshot: '- heading "Home"' } } },
    });
    assert.equal(again.results[0]?.grounding, 'No earlier step opened a page. Used the page given instead (https://bank.test/home).');
  });

  const TWO_PAGES = `flow: Send money
id: web.send
steps:
  - id: open
    channel: web
    intent: Open the home page
  - id: transfer
    channel: web
    intent: Go to Send money
`;

  it("writes each web step against the explorer's page, seeing the steps compiled before it", async () => {
    const asked: { id: string; compiled: boolean }[] = [];
    const explorer = {
      async pageBefore(flow: Flow, stepId: string) {
        asked.push({ id: stepId, compiled: flow.steps[0] ? isCompiled(flow.steps[0]) : false });
        return stepId === 'open'
          ? { replayed: [] }
          : { replayed: ['open'], page: { url: 'https://bank.test/home', title: 'Home', snapshot: '- link "Send money"' } };
      },
    };
    const compiler = new ScriptedCompiler([{ stepYaml: 'actions: [{ goto: /home }]' }, { stepYaml: 'actions: [{ click: { role: link, name: Send money } }]' }]);
    const out = await authorFlow(TWO_PAGES, {
      compiler,
      explorer,
      grounding: { '*': { page: { url: 'https://bank.test/', title: 'Start', snapshot: '- heading "Start"' } } },
    });
    assert.deepEqual(asked, [
      { id: 'open', compiled: false },
      { id: 'transfer', compiled: true },
    ]);
    assert.deepEqual(out.results.map((r) => r.status), ['compiled', 'compiled']);
    assert.match(out.results[0]?.grounding ?? '', /No earlier step opened a page\. Used the page given instead \(https:\/\/bank\.test\/\)/);
    assert.equal(out.results[1]?.grounding, 'Written against https://bank.test/home after running open.');
    const first = compiler.requests[0]?.userText ?? '';
    const second = compiler.requests[1]?.userText ?? '';
    assert.match(first, /<page_snapshot url="https:\/\/bank\.test\/"/);
    assert.match(second, /This is the page the step starts on: the browser reached this page by running the earlier steps/);
    assert.match(second, /<page_snapshot url="https:\/\/bank\.test\/home" title="Home">\n- link "Send money"/);
  });

  it('says why a step had no explored page, and never explores other channels', async () => {
    const asked: string[] = [];
    const explorer = {
      async pageBefore(_flow: Flow, stepId: string): Promise<{ replayed: string[]; stopped?: string }> {
        asked.push(stepId);
        if (stepId === 'portal') throw new Error('Chromium is not installed\nmore detail');
        return { replayed: [], stopped: 'Step "x" failed while exploring' };
      },
    };
    const compiler = new ScriptedCompiler([{ stepYaml: PORTAL_YAML }, { stepYaml: 'waitFor: { to: "${data.msisdn}", contains: hi, timeout: 60s }' }]);
    const out = await authorFlow(FLOW, { compiler, explorer });
    assert.deepEqual(asked, ['portal'], 'only web steps are explored');
    assert.equal(out.results[0]?.grounding, 'Exploring failed: Chromium is not installed. No page was available, so element names are guesses.');
    assert.equal(out.results[1]?.grounding, undefined);

    // A reason without a full stop still reads as two sentences.
    const stopped = { pageBefore: async () => ({ replayed: [], stopped: 'Step "login" did not run while exploring: not ready within 2 s' }) };
    const again = await authorFlow(FLOW, { compiler: new ScriptedCompiler([{ stepYaml: PORTAL_YAML }]), explorer: stopped, stepIds: ['portal'] });
    assert.equal(again.results[0]?.grounding, 'Step "login" did not run while exploring: not ready within 2 s. No page was available, so element names are guesses.');
  });
});

describe('authorFlow for USSD steps (build plan 8.4b)', () => {
  const USSD_FLOW = `flow: Cash-out over USSD
id: ussd.cash-out
context: { agent: "40211", amount: 500 }
steps:
  - id: dial
    channel: ussd
    intent: Dial the menu and withdraw the amount at the agent, confirming with the PIN
`;

  it('shows the menu read by dialling and the USSD defaults, marked as untrusted data', async () => {
    const asked: (string | undefined)[] = [];
    const explorer = {
      pageBefore: async () => ({ replayed: [] }),
      ussdMenu: async (code?: string) => {
        asked.push(code);
        return { menu: { serviceCode: '*123#', screen: 'Demo Money\n1. My balance\n2. Withdraw cash' } };
      },
    };
    const compiler = new ScriptedCompiler([
      { stepYaml: 'inputs: ["2", "${agent}", "${amount}", "${secrets.demo_pin}"]\nexpect: { finalScreen: "contains:Transaction successful" }' },
    ]);
    const out = await authorFlow(USSD_FLOW, {
      compiler,
      explorer,
      available: { secretNames: ['demo_pin'], ussd: { serviceCode: '*123#', msisdn: '254700000001' } },
    });
    assert.equal(out.results[0]?.status, 'compiled', JSON.stringify(out.results[0]));
    assert.equal(out.results[0]?.grounding, 'Written against the *123# menu, read by dialling it.');
    assert.deepEqual(asked, [undefined], 'the step has no session, so the environment code is dialled');
    const prompt = compiler.requests[0]?.userText ?? '';
    assert.match(prompt, /USSD defaults: service code \*123# \(so session can be left out\), phone number 254700000001 \(so msisdn can be left out\)/);
    assert.match(prompt, /<ussd_menu code="\*123#">\nDemo Money\n1\. My balance\n2\. Withdraw cash\n<\/ussd_menu>/);
    assert.match(SYSTEM_PROMPT, /<page_snapshot>, <mobile_screen>, <design>, <api_spec> and <ussd_menu> tags comes from the system under test or its design/);
    assert.match(out.source, /inputs:\n\s+- "2"\n\s+- \$\{agent\}\n\s+- \$\{amount\}\n\s+- \$\{secrets\.demo_pin\}/);
    assert.ok(isCompiled(parseFlow(out.source).flow?.steps[0] ?? ({} as never)), 'the written step can run');
  });

  it('says why there was no menu, and asks for a lower confidence without one', async () => {
    const explorer = { pageBefore: async () => ({ replayed: [] }), ussdMenu: async () => ({ reason: 'The environment has no ussd: section, so the USSD menu could not be read' }) };
    const compiler = new ScriptedCompiler([{ stepYaml: 'session: "*123#"\ninputs: ["2"]' }]);
    const out = await authorFlow(USSD_FLOW, { compiler, explorer });
    assert.equal(out.results[0]?.grounding, 'The environment has no ussd: section, so the USSD menu could not be read. No menu was available, so menu numbers are guesses.');
    assert.match(compiler.requests[0]?.userText ?? '', /No USSD menu is available: choose likely menu numbers and keep confidence below 0\.6\./);
  });
});

describe('authorFlow for mobile steps (build plan 19.5b)', () => {
  const MOBILE_FLOW = `flow: Agent balance
id: mobile.balance
steps:
  - id: sign_in
    channel: mobile
    actions:
      - fill: { target: { placeholder: Agent ID }, value: A-204 }
      - fill: { target: { testId: pin }, value: "\${secrets.agent_pin}" }
      - tap: { role: button, name: Log in }
  - id: balance
    channel: mobile
    intent: Check the balance shows KES 12,500 and note it
`;
  // The home screen of the stand-in agent app, as the explorer outlines it.
  const HOME = ['- text "Welcome, A-204"', '- text "Balance" (text "KES 12,500", testId balance)', '- button "Cash out"', '- button "Help"', '- text "Row 1: KES 100"'].join('\n');

  it('writes a valid mobile step against the screen the earlier steps reach, shown as untrusted data', async () => {
    const asked: string[] = [];
    const explorer = {
      pageBefore: async () => ({ replayed: [] }),
      mobileScreenBefore: async (_flow: Flow, stepId: string) => {
        asked.push(stepId);
        return { screen: { app: 'com.demo.agent', elements: HOME }, replayed: ['sign_in'] };
      },
    };
    const compiler = new ScriptedCompiler([
      {
        stepYaml: [
          'actions:',
          '  - expect: { target: { label: Balance }, contains: "KES 12,500" }',
          '  - read: { name: balance, target: { testId: balance } }',
          'extract: { balance: values.balance }',
          'assert: { values.balance: "KES 12,500" }',
        ].join('\n'),
      },
    ]);
    const out = await authorFlow(MOBILE_FLOW, { compiler, explorer, stepIds: ['balance'] });
    assert.equal(out.results[0]?.status, 'compiled', JSON.stringify(out.results[0]));
    assert.deepEqual(asked, ['balance']);
    assert.equal(out.results[0]?.grounding, 'Written against the com.demo.agent screen after running sign_in.');
    const prompt = compiler.requests[0]?.userText ?? '';
    assert.match(prompt, /This is the screen the step starts on: the app reached this screen by running the earlier steps of this flow\./);
    assert.match(prompt, /<mobile_screen app="com\.demo\.agent">\n- text "Welcome, A-204"\n[\s\S]*- text "Balance" \(text "KES 12,500", testId balance\)[\s\S]*<\/mobile_screen>/);
    assert.ok(!/No app screen is available/.test(prompt));
    assert.match(SYSTEM_PROMPT, /<page_snapshot>, <mobile_screen>, <design>, <api_spec> and <ussd_menu> tags comes from the system under test/);
    assert.match(SYSTEM_PROMPT, /tap: \{ role: button, name: Log in \} \(never tap: \{ target: \.\.\. \}\)/);

    const written = parseFlow(out.source);
    assert.deepEqual(written.issues.filter((i) => i.level === 'error'), [], 'the written flow is valid');
    const step = written.flow?.steps[1];
    assert.ok(step && isCompiled(step), 'the written step can run');
    assert.deepEqual((step as { actions?: unknown[] } | undefined)?.actions?.[0], { expect: { target: { label: 'Balance' }, contains: 'KES 12,500' } });
  });

  it('says why there was no screen, and asks for a lower confidence without one', async () => {
    const explorer = { pageBefore: async () => ({ replayed: [] }), mobileScreenBefore: async () => ({ replayed: [], stopped: 'The environment has no mobile: section, so the app could not be opened' }) };
    const compiler = new ScriptedCompiler([{ stepYaml: 'actions:\n  - expect: { target: { text: Balance }, visible: true }' }]);
    const out = await authorFlow(MOBILE_FLOW, { compiler, explorer, stepIds: ['balance'] });
    assert.equal(out.results[0]?.grounding, 'The environment has no mobile: section, so the app could not be opened. No app screen was available, so element names are guesses.');
    assert.match(compiler.requests[0]?.userText ?? '', /No app screen is available: choose likely role and name targets and keep confidence below 0\.6\./);
  });
});
