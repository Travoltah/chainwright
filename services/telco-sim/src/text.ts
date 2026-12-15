/**
 * SMS text: decoding `short_message` octets by data coding, reading the user data header of long messages, and
 * encoding text into parts for the test client.
 *
 * Data coding 0 is the GSM 03.38 default alphabet, one septet per octet (unpacked), which is how SMPP carries it.
 * 1 is ASCII, 3 is Latin-1, 8 is UCS-2 (big-endian UTF-16). Anything else is read as Latin-1.
 */

/** The GSM 03.38 default alphabet; position is the septet value. 0x1B (escape) is a placeholder here. */
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';

/** The extension table: characters written as 0x1B then this septet. */
const GSM_EXTENSION: ReadonlyMap<number, string> = new Map([
  [0x0a, '\f'],
  [0x14, '^'],
  [0x28, '{'],
  [0x29, '}'],
  [0x2f, '\\'],
  [0x3c, '['],
  [0x3d, '~'],
  [0x3e, ']'],
  [0x40, '|'],
  [0x65, '€'],
]);

const GSM_ESCAPE = 0x1b;
const BASIC_CODES = new Map<string, number>([...GSM_BASIC].map((c, i) => [c, i]));
BASIC_CODES.delete('\u001b');
const EXTENSION_CODES = new Map<string, number>([...GSM_EXTENSION].map(([code, c]) => [c, code]));

export const DATA_CODING = { GSM: 0, ASCII: 1, LATIN1: 3, UCS2: 8 } as const;

export function decodeGsm(octets: Buffer): string {
  let out = '';
  for (let i = 0; i < octets.length; i++) {
    const septet = octets.readUInt8(i) & 0x7f;
    if (septet === GSM_ESCAPE && i + 1 < octets.length) {
      const next = octets.readUInt8(++i) & 0x7f;
      // An unknown escape shows the basic character (GSM 03.38, 6.2.1.1).
      out += GSM_EXTENSION.get(next) ?? GSM_BASIC.charAt(next);
    } else if (septet !== GSM_ESCAPE) {
      out += GSM_BASIC.charAt(septet);
    }
  }
  return out;
}

/** Whether every character can be sent in the GSM default alphabet. */
export function isGsm(text: string): boolean {
  for (const c of text) if (!BASIC_CODES.has(c) && !EXTENSION_CODES.has(c)) return false;
  return true;
}

/** GSM septets, one per octet. Characters outside the alphabet become `replacement`. */
export function encodeGsm(text: string, replacement = '?'): Buffer {
  const out: number[] = [];
  for (const c of text) {
    const basic = BASIC_CODES.get(c);
    const ext = EXTENSION_CODES.get(c);
    if (basic !== undefined) out.push(basic);
    else if (ext !== undefined) out.push(GSM_ESCAPE, ext);
    else out.push(BASIC_CODES.get(replacement) ?? 0x3f);
  }
  return Buffer.from(out);
}

function decodeUcs2(octets: Buffer): string {
  const even = Buffer.from(octets.subarray(0, octets.length - (octets.length % 2)));
  return even.swap16().toString('utf16le');
}

function encodeUcs2(text: string): Buffer {
  return Buffer.from(text, 'utf16le').swap16();
}

/** The text of a message's octets (user data header already removed). */
export function decodeText(octets: Buffer, dataCoding: number): string {
  switch (dataCoding) {
    case DATA_CODING.GSM:
      return decodeGsm(octets);
    case DATA_CODING.UCS2:
      return decodeUcs2(octets);
    default:
      return octets.toString('latin1');
  }
}

/** One part of a long message: its reference, the number of parts, and this part's place (from 1). */
export interface PartInfo {
  ref: number;
  total: number;
  seq: number;
}

/**
 * Reads the user data header at the start of `octets` (present when esm_class has the UDHI bit, 0x40). Returns the
 * concatenation details when the header has them, and the octets after the header.
 */
export function readUdh(octets: Buffer): { part?: PartInfo; rest: Buffer } {
  if (octets.length === 0) return { rest: octets };
  const udhl = octets.readUInt8(0);
  if (1 + udhl > octets.length) return { rest: Buffer.alloc(0) };
  let part: PartInfo | undefined;
  let i = 1;
  while (i + 2 <= 1 + udhl) {
    const iei = octets.readUInt8(i);
    const len = octets.readUInt8(i + 1);
    const at = i + 2;
    if (at + len > 1 + udhl) break;
    if (iei === 0x00 && len === 3) part = { ref: octets.readUInt8(at), total: octets.readUInt8(at + 1), seq: octets.readUInt8(at + 2) };
    if (iei === 0x08 && len === 4) part = { ref: octets.readUInt16BE(at), total: octets.readUInt8(at + 2), seq: octets.readUInt8(at + 3) };
    i = at + len;
  }
  return { ...(part ? { part } : {}), rest: Buffer.from(octets.subarray(1 + udhl)) };
}

/** A user data header with the 8-bit concatenation element. */
export function writeUdh(part: PartInfo): Buffer {
  return Buffer.from([0x05, 0x00, 0x03, part.ref & 0xff, part.total, part.seq]);
}

/** One message's encoding: its data coding, and the octets of each part (with a user data header when there are several). */
export interface EncodedText {
  dataCoding: number;
  parts: Buffer[];
}

/**
 * Encodes text for sending: the GSM alphabet when every character fits, otherwise UCS-2. Text longer than one SMS
 * (160 GSM characters, or 70 in UCS-2) is split into parts of 153 or 67, each with a user data header that carries
 * `ref`. Escaped GSM characters and surrogate pairs are never split.
 */
export function encodeText(text: string, ref: number): EncodedText {
  const gsm = isGsm(text);
  const encode = gsm ? (s: string) => encodeGsm(s) : encodeUcs2;
  const whole = encode(text);
  const single = gsm ? 160 : 140;
  const dataCoding = gsm ? DATA_CODING.GSM : DATA_CODING.UCS2;
  if (whole.length <= single) return { dataCoding, parts: [whole] };
  const perPart = gsm ? 153 : 134;
  const chunks: Buffer[] = [];
  let current: Buffer[] = [];
  let size = 0;
  for (const c of text) {
    const b = encode(c);
    if (size + b.length > perPart) {
      chunks.push(Buffer.concat(current));
      current = [];
      size = 0;
    }
    current.push(b);
    size += b.length;
  }
  if (current.length > 0) chunks.push(Buffer.concat(current));
  if (chunks.length > 255) throw new RangeError('The text needs more than 255 parts.');
  return { dataCoding, parts: chunks.map((c, i) => Buffer.concat([writeUdh({ ref, total: chunks.length, seq: i + 1 }), c])) };
}
