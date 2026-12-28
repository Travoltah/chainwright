/**
 * Demo Money's USSD menu (build plan slice 8.3), driven by Chainwright's own USSD runner, so the menu answers what
 * the runner sends.
 */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { AdapterRegistry, parseUssdConfig, runFlow, UssdAdapter, type StepResult } from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import { DemoMoney } from './app.js';
import { MemoryStore } from './store.js';

const TOKEN = 'test-api-token';
const AMINA = '254700000001';
const BRIAN = '254700000002';
const GRACE = '254700000003';

describe('Demo Money USSD menu', () => {
  const store = new MemoryStore();
  let server: Server;
  let base = '';

  before(async () => {
    await store.init();
    server = new DemoMoney({ store, apiToken: TOKEN, agentPassword: 'portal' }).server();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(async () => {
    await setFault('none');
    await store.reset();
  });

  async function setFault(fault: string): Promise<void> {
    const res = await fetch(`${base}/api/admin/fault`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fault }),
    });
    assert.equal(res.status, 200);
  }

  /** Dials *123# from a number with the given replies, through Chainwright's USSD runner. */
  async function dial(msisdn: string, inputs: string[]): Promise<StepResult> {
    const { flow, issues } = parseFlow(
      ['flow: D', 'id: d', 'steps:', '  - id: dial', '    channel: ussd', `    msisdn: "${msisdn}"`, `    inputs: ${JSON.stringify(inputs)}`].join('\n'),
    );
    assert.ok(flow, JSON.stringify(issues));
    const adapters = new AdapterRegistry().register(new UssdAdapter(parseUssdConfig({ url: `${base}/ussd`, serviceCode: '*123#' })));
    const step = (await runFlow(flow, { adapters })).steps[0];
    assert.ok(step);
    return step;
  }
  const screens = (step: StepResult): string[] => (step.evidence[0]?.content ?? '').split('\n');

  it('shows the main menu and the balance after the PIN', async () => {
    const step = await dial(AMINA, ['1', '1357']);
    assert.equal(step.status, 'passed', step.message);
    assert.match(step.evidence[0]?.content ?? '', /Demo Money\n {2}1\. My balance\n {2}2\. Withdraw cash\n {2}3\. Mini statement\n {2}4\. Send money\n {2}5\. Buy airtime/);
    assert.match(screens(step).join('\n'), /Your balance is KES 5,000\n\(session ended\)$/);
  });

  it('withdraws cash at an agent: agent, amount, a confirmation with the fee, then the reference', async () => {
    const step = await dial(AMINA, ['2', '40211', '500', '1357']);
    assert.equal(step.status, 'passed', step.message);
    const transcript = step.evidence[0]?.content ?? '';
    assert.match(transcript, /Enter agent number/);
    assert.match(transcript, /Withdraw KES 500 at Riverside Shop \(40211\)\?\n {2}Fee KES 10\n {2}Enter PIN to confirm/);
    const ref = /Transaction successful\. Ref: (TX\w+)/.exec(transcript)?.[1];
    assert.ok(ref, transcript);
    assert.equal((await store.wallet(AMINA))?.balance, 4490);
    assert.equal((await store.transaction(ref))?.state, 'COMPLETED');

    const statement = await dial(AMINA, ['3', '1357']);
    assert.match(statement.evidence[0]?.content ?? '', new RegExp(`Last transactions:\\n {2}${ref} KES 500 agent 40211`));
  });

  it('sends money: the number, the amount, a confirmation with the name and fee, then the reference (13.2)', async () => {
    const step = await dial(AMINA, ['4', BRIAN, '300', '1357']);
    assert.equal(step.status, 'passed', step.message);
    const transcript = step.evidence[0]?.content ?? '';
    assert.match(transcript, /Enter the recipient's phone number/);
    assert.match(transcript, /Send KES 300 to Brian Mwangi \(254700000002\)\?\n {2}Fee KES 5\n {2}Enter PIN to confirm/);
    const ref = /Transaction successful\. Ref: (TX\w+)\n {2}KES 300 sent to Brian Mwangi \(254700000002\)\. Fee KES 5\./.exec(transcript)?.[1];
    assert.ok(ref, transcript);
    assert.equal((await store.wallet(AMINA))?.balance, 4695);
    assert.equal((await store.wallet(BRIAN))?.balance, 2800);
    const statement = await dial(AMINA, ['3', '1357']);
    assert.match(statement.evidence[0]?.content ?? '', new RegExp(`${ref} KES 300 to ${BRIAN}`));
  });

  it('buys airtime for my number or another number', async () => {
    const mine = await dial(AMINA, ['5', '1', '100', '1357']);
    assert.equal(mine.status, 'passed', mine.message);
    assert.match(mine.evidence[0]?.content ?? '', /Buy airtime for\n {2}1\. My number\n {2}2\. Another number/);
    assert.match(mine.evidence[0]?.content ?? '', /Buy KES 100 airtime for 254700000001\?\n {2}Enter PIN to confirm/);
    const other = await dial(AMINA, ['5', '2', '254711222333', '50', '1357']);
    assert.match(other.evidence[0]?.content ?? '', /Transaction successful\. Ref: TX\w+\n {2}KES 50 airtime for 254711222333\./);
    assert.equal((await store.wallet(AMINA))?.balance, 4850);
  });

  it('ends a transfer or airtime session on a number with no wallet, my own number, a bad number or a bad amount', async () => {
    const lastScreen = (step: StepResult): string => step.message ?? '';
    assert.match(lastScreen(await dial(AMINA, ['4', '254799999999', '1'])), /254799999999 has no Demo Money wallet\./);
    assert.match(lastScreen(await dial(AMINA, ['4', AMINA, '1'])), /You cannot send money to your own number\./);
    assert.match(lastScreen(await dial(AMINA, ['4', BRIAN, '5', '1'])), /Enter an amount from KES 10 to KES 70,000\./);
    assert.match(lastScreen(await dial(GRACE, ['4', BRIAN, '500', '9753', '1'])), /Not enough money\. You need KES 505\./);
    assert.match(lastScreen(await dial(AMINA, ['5', '2', '0711', '1'])), /Enter the number in the form 2547XXXXXXXX\./);
    assert.match(lastScreen(await dial(AMINA, ['5', '1', '20000', '1'])), /Enter an amount from KES 10 to KES 10,000\./);
    assert.match(lastScreen(await dial(AMINA, ['5', '9', '1'])), /Invalid choice\./);
    assert.equal((await store.wallet(AMINA))?.balance, 5000, 'nothing was taken');
  });

  it('takes the fee twice under the double-fee fault while showing the normal fee', async () => {
    await setFault('double-fee');
    const step = await dial(AMINA, ['2', '40211', '500', '1357']);
    assert.equal(step.status, 'passed', step.message);
    assert.match(step.evidence[0]?.content ?? '', /Fee KES 10\./);
    assert.equal((await store.wallet(AMINA))?.balance, 4480, 'the wallet lost the fee twice');
  });

  it('ends the session on a wrong PIN, an unknown agent, a bad amount, low funds or an unknown number', async () => {
    const lastScreen = (step: StepResult): string => step.message ?? '';
    assert.equal(lastScreen(await dial(AMINA, ['2', '40211', '500', '0000', '1'])), 'The session ended after reply 4 of 5. Last screen: "Wrong PIN. Try again later."');
    assert.match(lastScreen(await dial(AMINA, ['2', '99999', '500'])), /Agent 99999 was not found\./);
    assert.match(lastScreen(await dial(AMINA, ['2', '40211', '10', '1357'])), /Enter an amount from KES 50 to KES 70,000\./);
    assert.match(lastScreen(await dial(GRACE, ['2', '40211', '500', '9753', '1'])), /Not enough money\. You need KES 510\./);
    assert.match(lastScreen(await dial('254799999999', ['1'])), /This number has no Demo Money wallet\./);
    assert.match(lastScreen(await dial(AMINA, ['7', '1'])), /Invalid choice\./);
    assert.equal((await store.wallet(AMINA))?.balance, 5000, 'nothing was taken');
  });
});
