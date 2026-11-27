/**
 * Build plan slice 3.3, done when: table-driven tests show no detectable PII in any outgoing request.
 * Every case in the detector table goes through a real gateway, in every part of a request, and the request the
 * provider receives is checked: no original value, and nothing the detectors can still find.
 */
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GatewayClient, type LlmClient, type LlmRequest } from '@chainwright/llm';
import { createGateway, type CallLog } from '../server.js';
import { findPii } from './detectors.js';
import { FOUND, NOT_PII } from './detectors.test.js';
import { createRedactor, redactionKey } from './redactor.js';

const TOKEN = 'gateway-test-token-0123456789';

/** Every string the provider would send on: system prompt and message texts. */
const outgoingTexts = (r: LlmRequest): string[] => [r.system, ...r.messages.map((m) => m.content)];

describe('no detectable PII leaves the gateway', () => {
  let server: Server;
  let gateway: GatewayClient;
  let sent: LlmRequest | undefined;
  const logs: CallLog[] = [];
  // Echoes the last user message back, the way a model repeats values it was given.
  const provider: LlmClient = {
    provider: 'scripted',
    label: 'Scripted',
    model: 'scripted',
    complete: async (r) => {
      sent = r;
      return { text: r.messages.at(-1)?.content ?? '', stop: 'end', provider: 'scripted', model: 'scripted', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };

  before(async () => {
    server = createGateway({
      token: TOKEN,
      routing: { clientFor: () => provider, describe: () => [] },
      redactor: createRedactor(redactionKey(TOKEN)),
      log: (e) => logs.push(e),
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    gateway = new GatewayClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN });
  });
  after(() => new Promise<void>((ok) => server.close(() => ok())));

  for (const [text, expected] of FOUND) {
    it(`sends none of: ${expected.map(([, v]) => v).join(' | ')}`, async () => {
      const apiSpec = `paths:\n  /customers:\n    post:\n      example: |\n        ${text}\n`;
      const response = await gateway.complete({
        task: 'author',
        system: `Context for this flow: ${text}`,
        messages: [
          { role: 'user', content: `Step to compile: ${text}\n\nAPI definition:\n${apiSpec}` },
          { role: 'assistant', content: JSON.stringify({ notes: text }) },
          { role: 'user', content: text },
        ],
      });

      assert.ok(sent);
      const wire = JSON.stringify(sent);
      for (const [, value] of expected) {
        assert.ok(!wire.includes(value), `"${value}" reached the provider`);
        const digits = value.replace(/\D/g, '');
        if (digits.length >= 6) assert.ok(!wire.includes(digits), `the digits of "${value}" reached the provider`);
      }
      for (const t of outgoingTexts(sent)) assert.deepEqual(findPii(t), [], `still detectable in: ${t}`);

      assert.equal(response.text, text, 'values are put back into the answer the caller reads');
    });
  }

  it('sends text without PII unchanged', async () => {
    for (const text of NOT_PII) {
      await gateway.complete({ task: 'author', system: 's', messages: [{ role: 'user', content: text }] });
      assert.equal(sent?.messages[0]?.content, text);
    }
  });

  it('logs how many values of each kind were replaced, not the values', async () => {
    logs.length = 0;
    await gateway.complete({ task: 'author', system: 's', messages: [{ role: 'user', content: 'Mr John Kamau, 0712345678, 0722000111' }] });
    assert.deepEqual(logs[0]?.redacted, { name: 1, phone: 2 });
    assert.ok(!JSON.stringify(logs).includes('Kamau'));
  });
});
