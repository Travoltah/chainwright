import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { decodePdu, encodePdu, PduReader, smBody, STATUS, type Pdu } from './pdu.js';
import { SmppClient, SmppError } from './smpp-client.js';
import { TelcoSim } from './telco-sim.js';
import { encodeGsm, writeUdh } from './text.js';

const TOKEN = 'test-inbox-token';
const SMPP = { systemId: 'esme', password: 'pw123456' };

/** Sends raw PDUs on a fresh connection and collects the answers. */
async function raw(port: number, pdus: Buffer[], answers: number): Promise<Pdu[]> {
  return new Promise((resolve, reject) => {
    const reader = new PduReader();
    const got: Pdu[] = [];
    const socket = connect(port, '127.0.0.1', () => {
      for (const p of pdus) socket.write(p);
    });
    socket.on('data', (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) got.push(decodePdu(frame));
      if (got.length >= answers) {
        socket.destroy();
        resolve(got);
      }
    });
    socket.on('error', reject);
  });
}

describe('Telco Sim', () => {
  const sim = new TelcoSim({ token: TOKEN, smpp: SMPP });
  let http = '';
  let smppPort = 0;
  const auth = { authorization: `Bearer ${TOKEN}` };

  before(async () => {
    const ports = await sim.listen({ host: '127.0.0.1', httpPort: 0, smppPort: 0 });
    http = `http://127.0.0.1:${ports.httpPort}`;
    smppPort = ports.smppPort;
  });
  after(() => sim.close());

  const client = (mode?: 'transmitter' | 'receiver' | 'transceiver') => SmppClient.connect({ host: '127.0.0.1', port: smppPort, ...SMPP, ...(mode ? { mode } : {}) });

  it('takes one message over SMPP and one over HTTP, and lists both in the inbox API', async () => {
    const started = new Date().toISOString();
    const c = await client('transmitter');
    const [smppId] = await c.send({ from: 'DemoMoney', to: '254711000001', text: 'Cash-out TX9F2K: KES 500 paid.' });
    await c.unbind();

    const posted = await fetch(`${http}/api/messages`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'DemoMoney', to: '+254711000001', text: 'Your code is 482913' }),
    });
    assert.equal(posted.status, 201);
    const httpMessage = (await posted.json()) as { id: string; via: string };
    assert.equal(httpMessage.via, 'http');

    const res = await fetch(`${http}/api/messages?to=254711000001&since=${encodeURIComponent(started)}`, { headers: auth });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { now: string; messages: { id: string; from: string; to: string; text: string; via: string }[] };
    assert.ok(Date.parse(body.now) > 0);
    assert.deepEqual(
      body.messages.map((m) => [m.id, m.from, m.text, m.via]),
      [
        [httpMessage.id, 'DemoMoney', 'Your code is 482913', 'http'],
        [smppId, 'DemoMoney', 'Cash-out TX9F2K: KES 500 paid.', 'smpp'],
      ],
    );
  });

  it('sends a delivery receipt on a transceiver bind', async () => {
    const c = await client();
    const [id] = await c.send({ from: '22333', to: '254711000002', text: 'Receipt wanted', receipt: true });
    const receipt = await c.nextDelivery(2_000);
    assert.equal(receipt.esmClass, 0x04);
    assert.equal(receipt.source, '254711000002');
    assert.equal(receipt.destination, '22333');
    assert.match(receipt.shortMessage.toString('latin1'), new RegExp(`^id:${id} sub:001 dlvrd:001 submit date:\\d{10} done date:\\d{10} stat:DELIVRD err:000 text:Receipt wanted$`));
    await c.unbind();
  });

  it('sends the receipt for a transmitter to a receiver bound with the same system id', async () => {
    const rx = await client('receiver');
    const tx = await client('transmitter');
    const [id] = await tx.send({ from: '22333', to: '254711000003', text: 'Split binds', receipt: true });
    const receipt = await rx.nextDelivery(2_000);
    assert.match(receipt.shortMessage.toString('latin1'), new RegExp(`^id:${id} `));
    await tx.unbind();
    await rx.unbind();
  });

  it('joins a long message sent in parts, and decodes UCS-2', async () => {
    const c = await client('transmitter');
    const text = `Asante 🙏 ${'x'.repeat(100)}`;
    const ids = await c.send({ from: 'DemoMoney', to: '254711000004', text });
    assert.equal(ids.length, 2);
    await c.unbind();
    const [m] = sim.inbox.list({ to: '254711000004' });
    assert.equal(m?.text, text);
    assert.equal(m?.id, ids[1]);
  });

  it('refuses a wrong password or system id, and a second bind', async () => {
    await assert.rejects(SmppClient.connect({ host: '127.0.0.1', port: smppPort, systemId: 'esme', password: 'wrong' }), (e: unknown) => e instanceof SmppError && e.status === STATUS.ESME_RINVPASWD && /refused the bind \(ESME_RINVPASWD\)/.test(e.message));
    await assert.rejects(SmppClient.connect({ host: '127.0.0.1', port: smppPort, systemId: 'other', password: SMPP.password }), (e: unknown) => e instanceof SmppError && e.status === STATUS.ESME_RINVSYSID);
    const c = await client();
    const again = await c.request({ command: 'bind_transceiver', status: 0, sequence: 0, body: { ...SMPP, systemType: '', interfaceVersion: 0x34, addrTon: 0, addrNpi: 0, addressRange: '' } });
    assert.equal(again.status, STATUS.ESME_RALYBND);
    await c.unbind();
  });

  it('refuses submit_sm before a bind and on a receiver bind, and answers enquire_link', async () => {
    const submit = encodePdu({ command: 'submit_sm', status: 0, sequence: 5, body: smBody({ source: 'a', destination: '1', shortMessage: Buffer.from('x') }) });
    const enquire = encodePdu({ command: 'enquire_link', status: 0, sequence: 6 });
    const answers = await raw(smppPort, [submit, enquire], 2);
    assert.deepEqual(answers.map((a) => [a.command, a.status, a.sequence]), [
      ['submit_sm_resp', STATUS.ESME_RINVBNDSTS, 5],
      ['enquire_link_resp', 0, 6],
    ]);
    const rx = await client('receiver');
    await assert.rejects(rx.send({ from: 'a', to: '1', text: 'x' }), (e: unknown) => e instanceof SmppError && e.status === STATUS.ESME_RINVBNDSTS);
    await rx.enquireLink();
    await rx.unbind();
  });

  it('answers an unknown command with generic_nack and keeps the connection', async () => {
    const unknown = Buffer.from('0000001000000103000000000000002a', 'hex');
    const enquire = encodePdu({ command: 'enquire_link', status: 0, sequence: 43 });
    const answers = await raw(smppPort, [unknown, enquire], 2);
    assert.deepEqual(answers.map((a) => [a.command, a.status, a.sequence]), [
      ['generic_nack', STATUS.ESME_RINVCMDID, 42],
      ['enquire_link_resp', 0, 43],
    ]);
  });

  it('reads parts sent with SAR TLVs and text in the message_payload TLV', async () => {
    const c = await client('transmitter');
    const sar = (seq: number, text: string): Pdu => ({
      command: 'submit_sm',
      status: 0,
      sequence: 0,
      body: smBody({
        source: 'Bank',
        destination: '254711000005',
        shortMessage: encodeGsm(text),
        tlvs: [
          { tag: 0x020c, value: Buffer.from([0x01, 0x02]) },
          { tag: 0x020e, value: Buffer.from([2]) },
          { tag: 0x020f, value: Buffer.from([seq]) },
        ],
      }),
    });
    await c.request(sar(2, 'world'));
    await c.request(sar(1, 'hello '));
    await c.request({ command: 'submit_sm', status: 0, sequence: 0, body: smBody({ source: 'Bank', destination: '254711000006', shortMessage: Buffer.alloc(0), tlvs: [{ tag: 0x0424, value: encodeGsm('from the payload') }] }) });
    await c.request({ command: 'submit_sm', status: 0, sequence: 0, body: smBody({ source: 'Bank', destination: '254711000006', esmClass: 0x40, shortMessage: Buffer.concat([writeUdh({ ref: 1, total: 1, seq: 1 }), encodeGsm('one part')]) }) });
    await c.unbind();
    assert.equal(sim.inbox.list({ to: '254711000005' })[0]?.text, 'hello world');
    assert.deepEqual(sim.inbox.list({ to: '254711000006' }).map((m) => m.text), ['one part', 'from the payload']);
  });

  it('moves `since` by the difference between the two clocks', async () => {
    await fetch(`${http}/api/messages`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ from: 'x', to: '254711000007', text: 'clock' }) });
    const arrived = Date.now();
    // A caller whose clock runs an hour ahead: its "since", taken just before the message, is an hour in the future here.
    const ahead = 3_600_000;
    const q = (since: number, now: number) => fetch(`${http}/api/messages?to=254711000007&since=${since}&now=${now}`, { headers: auth }).then((r) => r.json() as Promise<{ messages: unknown[] }>);
    assert.equal((await q(arrived - 5_000 + ahead, Date.now() + ahead)).messages.length, 1);
    assert.equal((await q(arrived + 5_000 + ahead, Date.now() + ahead)).messages.length, 0);
    assert.equal((await q(arrived - 5_000 + ahead, Date.now())).messages.length, 0);
  });

  it('needs the token, checks fields and query values, and serves the page and health without one', async () => {
    assert.equal((await fetch(`${http}/api/messages`)).status, 401);
    assert.equal((await fetch(`${http}/api/messages`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const missing = await fetch(`${http}/api/messages`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ from: 'x', text: 'no number' }) });
    assert.equal(missing.status, 400);
    assert.equal(((await missing.json()) as { message: string }).message, 'Give to.');
    assert.equal((await fetch(`${http}/api/messages?since=yesterday`, { headers: auth })).status, 400);
    assert.equal((await fetch(`${http}/api/messages?limit=0`, { headers: auth })).status, 400);
    assert.equal((await fetch(`${http}/api/messages`, { method: 'DELETE', headers: auth })).status, 405);
    const page = await fetch(`${http}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.match(await page.text(), /SMS inbox/);
    assert.equal((await fetch(`${http}/inbox.js`)).status, 200);
    assert.deepEqual(await (await fetch(`${http}/health`)).json(), { status: 'ok', messages: sim.inbox.size });
  });
});
