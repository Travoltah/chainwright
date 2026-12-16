/** Demo Money's receipt SMS (build plan 9.5): sent over SMPP to Telco Sim after each cash-out. */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { TelcoSim } from '@chainwright/telco-sim';
import { DemoMoney } from './app.js';
import { cashOutReceipt, smppSender, type SmsMessage } from './sms.js';
import { MemoryStore } from './store.js';

const TOKEN = 'test-api-token';
const SMPP = { systemId: 'esme', password: 'pw123456' };

describe('Demo Money receipts by SMS', () => {
  const sim = new TelcoSim({ token: 'inbox', smpp: SMPP });
  let smppPort = 0;

  before(async () => {
    smppPort = (await sim.listen({ host: '127.0.0.1', httpPort: 0, smppPort: 0 })).smppPort;
  });
  after(() => sim.close());

  async function start(options: Partial<ConstructorParameters<typeof DemoMoney>[0]>): Promise<{ app: DemoMoney; server: Server; base: string }> {
    const store = new MemoryStore();
    await store.init();
    const app = new DemoMoney({ store, apiToken: TOKEN, agentPassword: 'x', ...options });
    const server = app.server();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { app, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  const cashOut = (base: string) =>
    fetch(`${base}/api/cash-outs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ msisdn: '254700000001', agent: '40211', amount: 500, pin: '1357' }),
    }).then((r) => r.json() as Promise<{ ref: string }>);

  it('words the receipt with the real new balance', () => {
    assert.equal(
      cashOutReceipt({ ref: 'TXAB12CD34', amount: 500, fee: 10, agent: '40211', agentName: 'Riverside Shop', balance: 4490 }),
      'Confirmed. TXAB12CD34: KES 500 withdrawn at agent 40211 (Riverside Shop). Fee KES 10. New balance KES 4,490.',
    );
  });

  it('sends the receipt over SMPP to Telco Sim after a cash-out, showing the balance the fault really left', async () => {
    const { app, server, base } = await start({
      sms: smppSender({ host: '127.0.0.1', port: smppPort, ...SMPP, from: 'DemoMoney' }),
      fault: 'double-fee',
    });
    try {
      const { ref } = await cashOut(base);
      await app.smsSent();
      const [message] = sim.inbox.list({ to: '254700000001' });
      assert.equal(message?.from, 'DemoMoney');
      assert.equal(message?.via, 'smpp');
      assert.equal(message?.text, `Confirmed. ${ref}: KES 500 withdrawn at agent 40211 (Riverside Shop). Fee KES 10. New balance KES 4,480.`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('still pays out when the SMS cannot be sent, and logs why', async () => {
    const logged: string[] = [];
    const sent: SmsMessage[] = [];
    const { app, server, base } = await start({
      sms: async (m) => {
        sent.push(m);
        throw new Error('SMSC down');
      },
      log: (m) => logged.push(m),
    });
    try {
      const { ref } = await cashOut(base);
      assert.match(ref, /^TX/);
      await app.smsSent();
      assert.equal(sent.length, 1);
      assert.deepEqual(logged, [`Could not send the receipt SMS for ${ref}: SMSC down`]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('sends nothing without a sender', async () => {
    const { app, server, base } = await start({});
    try {
      await cashOut(base);
      await app.smsSent();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
