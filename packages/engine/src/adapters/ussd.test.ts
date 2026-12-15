/**
 * The USSD channel (ADR 0044) against a small USSD application in the test: a cash-out menu answered over the
 * CON/END HTTP callback.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { EngineError } from '../errors.js';
import { MASK } from '../mask.js';
import { runFlow } from '../runner.js';
import { AdapterRegistry } from './registry.js';
import { parseUssdConfig, UssdAdapter } from './ussd.js';

const PIN = '1357';

/** The test's USSD application: the answer for the replies so far ("text"). */
function menu(text: string): { status?: number; body: string; delayMs?: number } {
  const replies = text === '' ? [] : text.split('*');
  const [choice, agent, amount, pin] = replies;
  if (replies.length === 0) return { body: 'CON Demo Money\n1. My balance\n2. Cash out\n7. Broken\n8. Down\n9. Slow' };
  if (choice === '1') return { body: 'END Your balance is KES 4,500' };
  if (choice === '7') return { body: '<html>Not a USSD page</html>' };
  if (choice === '8') return { status: 500, body: 'Internal error' };
  if (choice === '9') return { body: 'CON Still thinking', delayMs: 2_000 };
  if (choice !== '2') return { body: 'END Invalid choice' };
  if (agent === undefined) return { body: 'CON Enter agent number' };
  if (amount === undefined) return { body: 'CON Enter amount' };
  if (pin === undefined) return { body: `CON Withdraw KES ${amount} at agent ${agent}?\nEnter PIN` };
  if (pin !== PIN) return { body: 'END Wrong PIN. Try again later.' };
  return { body: `END Transaction successful. Ref: TX${agent}${amount}` };
}

describe('USSD channel', () => {
  let server: Server;
  let url = '';
  const seen: URLSearchParams[] = [];

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        seen.push(form);
        const answer = menu(form.get('text') ?? '');
        const send = (): void => {
          if (!res.destroyed) res.writeHead(answer.status ?? 200, { 'content-type': 'text/plain' }).end(answer.body);
        };
        if (answer.delayMs) setTimeout(send, answer.delayMs).unref();
        else send();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ussd`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const flowFrom = (yaml: string): Flow => {
    const { flow, issues } = parseFlow(yaml);
    assert.ok(flow, `flow should be valid: ${JSON.stringify(issues)}`);
    return flow;
  };
  const adapters = (config: Record<string, unknown> | undefined): AdapterRegistry =>
    new AdapterRegistry().register(new UssdAdapter(parseUssdConfig(config)));

  it('dials, sends each reply, reads each screen, and masks the PIN', async () => {
    seen.length = 0;
    const flow = flowFrom(`
flow: Cash-out over USSD
id: test.ussd
data: [{ msisdn: "254700000001" }]
context: { agent: "40211", amount: 500 }
steps:
  - id: dial
    channel: ussd
    session: "*123#"
    msisdn: "\${data.msisdn}"
    inputs: ["2", "\${agent}", "\${amount}", "\${secrets.pin}"]
    expect: { finalScreen: "contains:Transaction successful" }
    extract: { txnRef: "regex:Ref[: ]+(\\\\w+)" }
    assert: { ended: true, "screens[1].screen": "Enter agent number" }
`);
    const result = await runFlow(flow, {
      data: { msisdn: '254700000001' },
      secrets: { pin: PIN },
      adapters: adapters({ url, networkCode: 63902 }),
    });
    const step = result.steps[0];
    assert.equal(step?.status, 'passed', step?.message);
    assert.equal(step?.extracted.txnRef, 'TX40211500');
    assert.equal(seen.length, 5, 'one request to dial and one per reply');
    assert.deepEqual(
      seen.map((f) => f.get('text')),
      ['', '2', '2*40211', '2*40211*500', `2*40211*500*${PIN}`],
    );
    const first = seen[0];
    assert.equal(first?.get('serviceCode'), '*123#');
    assert.equal(first?.get('phoneNumber'), '254700000001');
    assert.equal(first?.get('networkCode'), '63902');
    assert.match(first?.get('sessionId') ?? '', /^cw-[0-9a-f-]{36}$/);
    assert.equal(new Set(seen.map((f) => f.get('sessionId'))).size, 1, 'one session id for the whole session');

    const shown = JSON.stringify(result);
    assert.ok(!shown.includes(PIN), 'the PIN never appears in the result');
    const transcript = step?.evidence.find((e) => e.kind === 'transcript')?.content ?? '';
    assert.match(transcript, /^Dial \*123# from 254700000001/);
    assert.match(transcript, new RegExp(`> ${MASK}`));
    assert.match(transcript, /Transaction successful\. Ref: TX40211500\n\(session ended\)$/);
  });

  it('fails a step whose session ends before every reply is sent, quoting the last screen', async () => {
    const flow = flowFrom(`
flow: Wrong PIN
id: test.ussd-wrong-pin
steps:
  - id: dial
    channel: ussd
    inputs: ["2", "40211", "500", "0000", "1"]
`);
    const result = await runFlow(flow, { adapters: adapters({ url, serviceCode: '*123#', msisdn: '254700000002' }) });
    const step = result.steps[0];
    assert.equal(step?.status, 'failed');
    assert.equal(step?.message, 'The session ended after reply 4 of 5. Last screen: "Wrong PIN. Try again later."');
    assert.match(step?.evidence[0]?.content ?? '', /Wrong PIN/);
  });

  it('ends with ended: false when the application is still waiting after the last reply', async () => {
    const flow = flowFrom(`
flow: Walk away
id: test.ussd-open
steps:
  - id: dial
    channel: ussd
    inputs: ["2"]
    assert: { ended: false, finalScreen: Enter agent number }
`);
    const result = await runFlow(flow, { adapters: adapters({ url, serviceCode: '*123#', msisdn: '254700000003' }) });
    assert.equal(result.steps[0]?.status, 'passed', result.steps[0]?.message);
  });

  it('stops with a plain message on a slow screen, an error status, or an answer that is not USSD', async () => {
    const run = async (reply: string, extra: Record<string, unknown> = {}) => {
      const flow = flowFrom(`
flow: Problems
id: test.ussd-problems
steps:
  - id: dial
    channel: ussd
    inputs: ["${reply}"]
`);
      return (await runFlow(flow, { adapters: adapters({ url, serviceCode: '*123#', msisdn: '254700000004', ...extra }) })).steps[0];
    };
    const slow = await run('9', { screenTimeout: '300ms' });
    assert.equal(slow?.status, 'error');
    assert.equal(slow?.message, 'No screen came back within 300ms after reply 1 of 1 (ussd.screenTimeout).');
    assert.match(slow?.evidence[0]?.content ?? '', /\(no screen\)/);

    const down = await run('8');
    assert.equal(down?.status, 'error');
    assert.equal(down?.message, 'The USSD application answered 500 Internal Server Error: "Internal error"');

    const html = await run('7');
    assert.match(html?.message ?? '', /does not start with CON or END, so it is not a USSD screen: "<html>Not a USSD page<\/html>"\. Check ussd\.url/);
  });

  it('says what to add when the environment has no ussd: section, no code or no phone number', async () => {
    const flow = (fields: string): Flow =>
      flowFrom(`
flow: Missing settings
id: test.ussd-missing
steps:
  - id: dial
    channel: ussd
${fields}
    inputs: ["1"]
`);
    const message = async (f: Flow, config: Record<string, unknown> | undefined) =>
      (await runFlow(f, { adapters: adapters(config) })).steps[0]?.message ?? '';
    assert.match(await message(flow('    session: "*123#"'), undefined), /USSD steps need a ussd: section in the environment/);
    assert.match(await message(flow('    msisdn: "254700000005"'), { url }), /No code to dial\. Set session: "\*123#" on the step, or ussd\.serviceCode/);
    assert.match(await message(flow('    session: "*123#"'), { url }), /No phone number to dial from\. Set msisdn on the step/);
  });

  it('validates the ussd: section with messages naming the setting', () => {
    assert.equal(parseUssdConfig(undefined), undefined);
    assert.deepEqual(parseUssdConfig({ url, msisdn: 254700000001 }), { url, protocol: 'callback', msisdn: '254700000001', screenTimeout: '10s' });
    assert.throws(() => parseUssdConfig({ serviceCode: '*123#' }), (e: unknown) => e instanceof EngineError && /^ussd\.url: /.test(e.message));
    assert.throws(() => parseUssdConfig({ url, protocol: 'smpp' }), /^EngineError: ussd\.protocol: /);
    assert.throws(() => parseUssdConfig({ url, screenTimeout: 'soon' }), /ussd\.screenTimeout: Use a duration/);
    assert.throws(() => parseUssdConfig({ url, pin: '1' }), /ussd: Unrecognized key/);
  });
});
