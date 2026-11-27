import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LlmRequest } from '@chainwright/llm';
import { createRedactor, redactionKey } from './redactor.js';

const KEY = redactionKey('gateway-test-token-0123456789');

const request = (user: string, extra: Partial<LlmRequest> = {}): LlmRequest => ({
  task: 'author',
  system: 'Compile steps.',
  messages: [{ role: 'user', content: user }],
  ...extra,
});

describe('redactor', () => {
  it('replaces values with keyed placeholders, the same value with the same placeholder', () => {
    const r = createRedactor(KEY).redact(request('Pay 0712345678 then text 0712345678 and jane@x.org'));
    const text = r.request.messages[0]?.content ?? '';
    const phones = text.match(/\[PHONE_[0-9a-f]{6}\]/g) ?? [];
    assert.equal(phones.length, 2);
    assert.equal(phones[0], phones[1]);
    assert.match(text, /^Pay \[PHONE_[0-9a-f]{6}\] then text \[PHONE_[0-9a-f]{6}\] and \[EMAIL_[0-9a-f]{6}\]$/);
    assert.deepEqual(r.counts, { phone: 1, email: 1 });
  });

  it('gives a value the same placeholder in every request, and a different one under another key', () => {
    const a = createRedactor(KEY).redact(request('0712345678')).request.messages[0]?.content;
    const b = createRedactor(KEY).redact(request('call 0712345678')).request.messages[0]?.content;
    const other = createRedactor(redactionKey('another-token-0123456789')).redact(request('0712345678')).request.messages[0]?.content;
    assert.equal(b, `call ${a}`);
    assert.notEqual(other, a);
  });

  it('redacts the system prompt and earlier answers, and leaves replay data and the schema alone', () => {
    const replay = [{ type: 'text', text: '[PHONE_abcdef]' }];
    const schema = { type: 'object', properties: { email: { type: 'string' } }, required: ['email'], additionalProperties: false };
    const r = createRedactor(KEY).redact({
      task: 'author',
      system: 'Operator: Mr John Kamau',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'Sent to jane@x.org', replay },
        { role: 'user', content: 'again' },
      ],
      json: { name: 'x', schema },
    });
    assert.match(r.request.system, /^Operator: Mr \[NAME_[0-9a-f]{6}\]$/);
    const assistant = r.request.messages[1];
    assert.ok(assistant?.role === 'assistant');
    assert.match(assistant.content, /^Sent to \[EMAIL_[0-9a-f]{6}\]$/);
    assert.equal(assistant.replay, replay);
    assert.equal(r.request.json?.schema, schema);
  });

  it('puts values back into the answer, escaped inside JSON, and leaves unknown placeholders', () => {
    const r = createRedactor(KEY).redact(request('Customer: Mrs Ann "Nana" Oduya? No: my name is Amina Odhiambo, 0712345678'));
    const sent = r.request.messages[0]?.content ?? '';
    const name = sent.match(/\[NAME_[0-9a-f]{6}\]/g)?.at(-1) ?? '';
    const phone = sent.match(/\[PHONE_[0-9a-f]{6}\]/)?.[0] ?? '';
    assert.equal(r.restore(`Hello ${name}, we call ${phone}. [PHONE_000000]`, false), 'Hello Amina Odhiambo, we call 0712345678. [PHONE_000000]');
    assert.equal(r.restore(sent, false), 'Customer: Mrs Ann "Nana" Oduya? No: my name is Amina Odhiambo, 0712345678');

    const q = createRedactor(KEY).redact(request("first_name: O'Brien-Zoë"));
    const tag = q.request.messages[0]?.content.match(/\[NAME_[0-9a-f]{6}\]/)?.[0] ?? '';
    const json = JSON.stringify({ step_yaml: `first: ${tag}` });
    assert.deepEqual(JSON.parse(q.restore(json, true)), { step_yaml: "first: O'Brien-Zoë" }, 'restored JSON still parses');
  });

  it('skips disabled kinds and allowed values, and does nothing when off', () => {
    const text = 'Mr John Kamau, 0712345678, +254700000000';
    const r = createRedactor(KEY, { disable: ['name'], allow: ['+254700000000'] }).redact(request(text));
    assert.match(r.request.messages[0]?.content ?? '', /^Mr John Kamau, \[PHONE_[0-9a-f]{6}\], \+254700000000$/);
    const off = createRedactor(KEY, { enabled: false });
    assert.deepEqual(off.kinds, []);
    assert.equal(off.redact(request(text)).request.messages[0]?.content, text);
  });
});
