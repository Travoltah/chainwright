import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DATA_CODING, decodeGsm, decodeText, encodeGsm, encodeText, isGsm, readUdh, writeUdh } from './text.js';

describe('SMS text', () => {
  it('decodes the GSM default alphabet, extension characters included', () => {
    // "@£$" are septets 0, 1, 2; "€" and "{" are escaped.
    assert.equal(decodeGsm(Buffer.from([0x00, 0x01, 0x02, 0x1b, 0x65, 0x1b, 0x28])), '@£$€{');
    assert.equal(decodeGsm(Buffer.from('Code 123456', 'latin1')), 'Code 123456');
    assert.equal(decodeGsm(Buffer.from([0x11, 0x5d, 0x7d])), '_Ññ');
  });

  it('maps all 128 septets one to one', () => {
    const all = Buffer.from([...Array(128).keys()].filter((n) => n !== 0x1b));
    const text = decodeGsm(all);
    assert.equal([...text].length, 127);
    assert.deepEqual(encodeGsm(text), all);
  });

  it('encodes back what it decodes, and replaces characters outside the alphabet', () => {
    const text = 'Paid KES 500 to [agent] ~ €2 ^_^ \\ |';
    assert.equal(isGsm(text), true);
    assert.equal(decodeGsm(encodeGsm(text)), text);
    assert.equal(isGsm('Asante 🙏'), false);
    assert.equal(decodeGsm(encodeGsm('a✓b')), 'a?b');
  });

  it('decodes Latin-1, ASCII and UCS-2', () => {
    assert.equal(decodeText(Buffer.from('Grüße', 'latin1'), DATA_CODING.LATIN1), 'Grüße');
    assert.equal(decodeText(Buffer.from('plain', 'latin1'), DATA_CODING.ASCII), 'plain');
    assert.equal(decodeText(Buffer.from('00480069d83dde4f', 'hex'), DATA_CODING.UCS2), 'Hi🙏');
  });

  it('reads 8-bit and 16-bit concatenation headers', () => {
    assert.deepEqual(readUdh(Buffer.concat([writeUdh({ ref: 7, total: 3, seq: 2 }), Buffer.from('abc')])), { part: { ref: 7, total: 3, seq: 2 }, rest: Buffer.from('abc') });
    assert.deepEqual(readUdh(Buffer.from('060804012c0201ff', 'hex')), { part: { ref: 300, total: 2, seq: 1 }, rest: Buffer.from([0xff]) });
    assert.deepEqual(readUdh(Buffer.from('0322010041', 'hex')), { rest: Buffer.from('A') });
  });

  it('sends short text as one part without a header', () => {
    const e = encodeText('Your code is 123456', 9);
    assert.equal(e.dataCoding, DATA_CODING.GSM);
    assert.deepEqual(e.parts, [encodeGsm('Your code is 123456')]);
    assert.equal(encodeText('x'.repeat(160), 1).parts.length, 1);
  });

  it('splits long text into parts of 153 GSM characters or 67 UCS-2 characters, never inside a character', () => {
    const gsm = encodeText('€'.repeat(100), 4);
    assert.equal(gsm.parts.length, 2);
    for (const p of gsm.parts) assert.ok(p.length <= 159);
    assert.equal(gsm.parts.map((p) => decodeGsm(readUdh(p).rest)).join(''), '€'.repeat(100));
    const ucs = encodeText('🙏'.repeat(40), 5);
    assert.equal(ucs.dataCoding, DATA_CODING.UCS2);
    assert.equal(ucs.parts.length, 2);
    assert.deepEqual(ucs.parts.map((p) => readUdh(p).part), [{ ref: 5, total: 2, seq: 1 }, { ref: 5, total: 2, seq: 2 }]);
    assert.equal(ucs.parts.map((p) => decodeText(readUdh(p).rest, DATA_CODING.UCS2)).join(''), '🙏'.repeat(40));
  });
});
