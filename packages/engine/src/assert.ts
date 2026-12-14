/**
 * Checks on step output. Each assert entry is "path: expected".
 *
 * Expected can be a plain value (compared loosely: 500 equals "500" and "500.00")
 * or a matcher string:
 *   exists | absent | contains:<text> | matches:<regex> | not:<value>
 *   gt:<n> | gte:<n> | lt:<n> | lte:<n> | eq:<value>
 * Spaces around the value of not, eq and the numeric matchers are ignored; contains and matches keep them.
 */
import { isDeepStrictEqual } from 'node:util';
import { asNumber } from '@chainwright/flow-schema';
import { getPath } from './path.js';

export interface AssertionResult {
  path: string;
  expected: unknown;
  actual: unknown;
  pass: boolean;
  message: string;
}

const MATCHER = /^(contains|matches|not|gt|gte|lt|lte|eq):([\s\S]*)$/;

export function checkAssertions(spec: Record<string, unknown>, data: Record<string, unknown>): AssertionResult[] {
  return Object.entries(spec).map(([path, expected]) => checkOne(path, expected, data));
}

function show(v: unknown): string {
  if (v === undefined) return 'nothing';
  if (typeof v === 'string') return JSON.stringify(v);
  const s = JSON.stringify(v);
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

export function looseEqual(actual: unknown, expected: unknown): boolean {
  const a = asNumber(actual);
  const b = asNumber(expected);
  if (a !== undefined && b !== undefined) return Math.abs(a - b) < 1e-9;
  if (typeof actual === 'object' || typeof expected === 'object') return isDeepStrictEqual(actual, expected);
  return String(actual) === String(expected);
}

function checkOne(path: string, expected: unknown, data: Record<string, unknown>): AssertionResult {
  const { found, value: actual } = getPath(data, path);
  const result = (pass: boolean, want: string): AssertionResult => ({
    path,
    expected,
    actual,
    pass,
    message: pass ? `${path} ${want}` : `${path}: expected ${want}, got ${show(actual)}`,
  });

  if (expected === 'exists') return result(found && actual !== null, 'to exist');
  if (expected === 'absent') return result(!found || actual === null, 'to be absent');

  if (typeof expected === 'string') {
    const m = MATCHER.exec(expected);
    if (m) {
      const op = m[1];
      const arg = m[2] ?? '';
      switch (op) {
        case 'contains':
          return result(found && String(actual).includes(arg), `to contain ${JSON.stringify(arg)}`);
        case 'matches': {
          let re: RegExp;
          try {
            re = new RegExp(arg);
          } catch {
            return result(false, `to match a valid pattern (${arg} is not one)`);
          }
          return result(found && re.test(String(actual)), `to match /${arg}/`);
        }
        // Spaces around the value are ignored, as for the numeric matchers: "eq: COMPLETED" is "eq:COMPLETED".
        case 'not':
          return result(found && !looseEqual(actual, arg.trim()), `not to be ${JSON.stringify(arg.trim())}`);
        case 'eq':
          return result(found && looseEqual(actual, arg.trim()), `to be ${JSON.stringify(arg.trim())}`);
        default: {
          const a = asNumber(actual);
          const b = asNumber(arg.trim());
          const words = { gt: 'more than', gte: 'at least', lt: 'less than', lte: 'at most' } as const;
          const want = `${words[op as keyof typeof words]} ${arg.trim()}`;
          if (a === undefined || b === undefined) return result(false, want);
          const pass = op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
          return result(pass, want);
        }
      }
    }
  }
  return result(found && looseEqual(actual, expected), `to be ${show(expected)}`);
}
