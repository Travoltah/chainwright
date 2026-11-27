/**
 * PII detectors for free text (build plan slice 3.3, ADR 0022). Each finds values of one kind; patterns are
 * checked with a validity test where one exists (Luhn, IBAN mod 97, dates) to keep false alarms down.
 * Detectors that rely on a label ("account no:", "first_name:", "Mr") return only the value, not the label.
 */

export const PII_KINDS = ['email', 'phone', 'card', 'account', 'national_id', 'name'] as const;
export type PiiKind = (typeof PII_KINDS)[number];

export interface PiiMatch {
  kind: PiiKind;
  start: number;
  end: number;
  value: string;
}

interface Detector {
  kind: PiiKind;
  /** Regex with the `g` and `d` flags. The value is capture group 1 when the regex has one, else the whole match. */
  pattern: RegExp;
  /** Extra check on the value; false drops the match. */
  valid?: (value: string) => boolean;
}

const digitsOf = (s: string): string => s.replace(/\D/g, '');

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

export function validIban(value: string): boolean {
  const iban = value.replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rest = 0;
  for (const ch of moved) {
    const n = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of n) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

/** South African identity number: YYMMDD, 7 more digits, Luhn check digit. */
export function validSaId(value: string): boolean {
  if (!/^\d{13}$/.test(value) || !luhn(value)) return false;
  const month = Number(value.slice(2, 4));
  const day = Number(value.slice(4, 6));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/** Country codes whose mobile numbers are often written without a plus (11 to 13 digits in all). */
const COUNTRY_CODES = '254|255|256|250|257|260|263|265|251|234|233|221|225|237|243|212|27|44|49|33|91';
/** A capitalised word in any alphabet: Zoë, José, Ngũgĩ. Patterns that use it need the `u` flag. */
const NAME_WORD = "\\p{Lu}[\\p{Ll}'’-]+";

/**
 * After a label: optional quote, then `:`, `=`, `#` or just a space ("passport no A1234567"). Quotes may be
 * escaped (`\"`, `\\\"`, ...), because prompts often hold JSON inside JSON strings.
 */
const QUOTE = `(?:\\\\*["'])?`;
const KEY_END = `${QUOTE}\\s*[:=#]?\\s*${QUOTE}`;

/** In priority order: when two matches overlap, the earlier detector wins. */
const DETECTORS: Detector[] = [
  { kind: 'email', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/dg },

  // National IDs: labelled values, then formats that identify themselves.
  {
    kind: 'national_id',
    pattern: new RegExp(
      `\\b(?:national[ _-]?id(?:[ _-]?(?:no|number))?|id[ _-]?(?:no|number)|identity[ _-]?(?:no|number|card)|nin|ssn|passport(?:[ _-]?(?:no|number))?|idnumber|nationalid)${KEY_END}([A-Z0-9][A-Z0-9-]{4,19})(?![A-Za-z0-9])`,
      'dgi',
    ),
    valid: (v) => /\d/.test(v),
  },
  { kind: 'national_id', pattern: /(?<![\w-])\d{13}(?![\w-])/dg, valid: validSaId },
  { kind: 'national_id', pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/dg },
  { kind: 'national_id', pattern: /\b[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/dg },

  // Accounts: IBANs, payment cards, labelled account numbers.
  { kind: 'account', pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/dg, valid: validIban },
  { kind: 'card', pattern: /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/dg, valid: (v) => luhn(digitsOf(v)) },
  {
    kind: 'account',
    pattern: new RegExp(`\\b(?:account|acct|a/c|iban|bank[ _-]?account)(?:[ _-]?(?:no|number|num|nr|#))?${KEY_END}(\\d(?:[ -]?\\d){5,29})(?!\\d)`, 'dgi'),
  },

  // Phone numbers (MSISDN): labelled, international, without the plus, national.
  {
    kind: 'phone',
    pattern: new RegExp(`\\b(?:phone|mobile|msisdn|tel(?:ephone)?|cell(?:phone)?)(?:[ _-]?(?:no|number|num))?${KEY_END}(\\+?\\d(?:[ .-]?\\d){5,15})(?!\\d)`, 'dgi'),
  },
  { kind: 'phone', pattern: /(?<![\w+])(?:\+|\b00)(?:[ .-]?\(?\d\)?){8,15}(?![\d])/dg },
  // Not after or before a dash, so the parts of UUIDs and similar ids are not taken for phone numbers.
  { kind: 'phone', pattern: new RegExp(`(?<![\\w+-])(?:${COUNTRY_CODES})\\d{9,10}(?![\\w-])`, 'dg') },
  { kind: 'phone', pattern: /(?<![\w+.-])0[1-9](?:[ -]?\d){8,9}(?![\w.-])/dg },

  // Names: after a title, an introduction, a role, or in a person-name field.
  { kind: 'name', pattern: new RegExp(`\\b(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Sir|Madam)\\.?\\s+(${NAME_WORD}(?:\\s+${NAME_WORD}){0,2})`, 'dgu') },
  { kind: 'name', pattern: new RegExp(`\\b(?:[Mm]y name is|[Nn]ame is|[Nn]amed)\\s+(${NAME_WORD}(?:\\s+${NAME_WORD}){0,2})`, 'dgu') },
  {
    kind: 'name',
    pattern: new RegExp(`\\b(?:customer|client|account holder|holder|beneficiary|recipient|payee|payer|sender|subscriber)\\s+(${NAME_WORD}\\s+${NAME_WORD}(?:\\s+${NAME_WORD})?)`, 'dgu'),
  },
  {
    kind: 'name',
    pattern: new RegExp(
      `\\b(?:first|last|sur|full|given|family|middle|customer|holder|account|beneficiary|display|maiden)[ _-]?name${QUOTE}\\s*[:=]\\s*${QUOTE}(\\p{L}[\\p{L}'’.-]*(?: \\p{L}[\\p{L}'’.-]*){0,3})`,
      'dgiu',
    ),
  },
];

/** Every PII value in `text`, without overlaps, in order. `kinds` limits which detectors run. */
export function findPii(text: string, kinds: readonly PiiKind[] = PII_KINDS): PiiMatch[] {
  const found: PiiMatch[] = [];
  const taken: [number, number][] = [];
  const overlaps = (s: number, e: number): boolean => taken.some(([a, b]) => s < b && e > a);
  for (const d of DETECTORS) {
    if (!kinds.includes(d.kind)) continue;
    d.pattern.lastIndex = 0;
    for (const m of text.matchAll(d.pattern)) {
      const span = m.indices?.[1] ?? m.indices?.[0];
      if (!span) continue;
      const [start, end] = span;
      const value = text.slice(start, end);
      if (d.valid && !d.valid(value)) continue;
      if (overlaps(start, end)) continue;
      taken.push([start, end]);
      found.push({ kind: d.kind, start, end, value });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}
