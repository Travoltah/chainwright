/**
 * Telling secret values from secret names: keys that name a secret (`dbPassword`, `loginPin`), and data cells that
 * refer to a secret (`secret:agent_07_pin`, ADR 0047). Environments and data sets both refuse secret values.
 */
import { rowLabel, type DataRow } from './dataset.js';

/** Secret names: lower-case letters, digits and underscores, such as `login_pin`. */
export const SECRET_NAME = /^[a-z0-9_]+$/;

// Keys whose last word is one of these hold a secret: dbPassword, loginPin, x-api-key, clientSecret.
// Only the last word counts, so tokenUrl, pinLength and secretName are ordinary settings.
const SECRET_WORDS = new Set([
  'password',
  'passwd',
  'passcode',
  'pwd',
  'secret',
  'token',
  'pin',
  'otp',
  'credential',
  'credentials',
  'cookie',
  'authorization',
  'apikey',
  'privatekey',
  'accesskey',
]);

function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when a key such as `dbPassword` or `X-Api-Key` names a secret. */
export function isSecretKey(key: string): boolean {
  const w = words(key);
  const last = w.at(-1);
  if (last === undefined) return false;
  return SECRET_WORDS.has(last) || (w.length >= 2 && SECRET_WORDS.has(w.slice(-2).join('')));
}

/** A secret name suggested for a key: `loginPin` -> `login_pin`. */
export function suggestSecretName(key: string): string {
  return words(key).join('_') || 'my_secret';
}

const SECRET_REF = /^secret:(.*)$/;

/**
 * The secret a data cell refers to: `secret:agent_07_pin` gives `agent_07_pin`. Undefined for other values; a
 * reference with a name that is not a valid secret name gives `{ invalid }`.
 */
export function secretRef(value: unknown): string | { invalid: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const m = SECRET_REF.exec(value.trim());
  if (!m) return undefined;
  const name = (m[1] ?? '').trim();
  return SECRET_NAME.test(name) ? name : { invalid: name };
}

/** The names of the secrets that data rows refer to, sorted. */
export function dataSecretNames(rows: readonly DataRow[]): string[] {
  const names = new Set<string>();
  for (const row of rows) {
    for (const v of Object.values(row)) {
      const ref = secretRef(v);
      if (typeof ref === 'string') names.add(ref);
    }
  }
  return [...names].sort();
}

/** A data cell that holds a secret value, or a secret reference with a name that is not valid. */
export interface DataSecretProblem {
  /** 0-based row index. */
  row: number;
  column: string;
  /** Plain message naming the row (prefixed with `where`) and the column. */
  message: string;
}

/**
 * Data cells that hold a secret value instead of a `secret:<name>` reference (a column such as `pin` or `password`
 * with a value in it), and references with names that are not valid.
 */
export function findDataSecretProblems(rows: readonly DataRow[], where: string): DataSecretProblem[] {
  const problems: DataSecretProblem[] = [];
  rows.forEach((row, i) => {
    const who = `${where} row ${i + 1}${rowLabel(row, i) === `row ${i + 1}` ? '' : ` (${rowLabel(row, i)})`}`;
    for (const [key, value] of Object.entries(row)) {
      const ref = secretRef(value);
      if (ref !== undefined && typeof ref !== 'string') {
        problems.push({ row: i, column: key, message:
          `${who}: "${key}" refers to the secret "${ref.invalid}", which is not a valid secret name. ` +
            'Secret names use lower-case letters, digits and underscores, such as secret:agent_07_pin.',
        });
        continue;
      }
      const filled = (typeof value === 'string' && value.trim().length > 0) || typeof value === 'number';
      if (ref === undefined && filled && isSecretKey(key)) {
        const name = suggestSecretName(key);
        problems.push({ row: i, column: key, message:
          `${who}: "${key}" looks like a secret value. Data never holds secret values: store it as a secret ` +
            `(CW_SECRET_${name.toUpperCase()} when running locally) and write secret:${name} in the cell instead.`,
        });
      }
    }
  });
  return problems;
}
