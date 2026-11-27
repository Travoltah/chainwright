/**
 * Checks cron expressions and time zones before they reach Temporal, so a mistake gets a plain message naming
 * the field (slice 2.8). Five fields: minute, hour, day of month, month, day of week.
 */

interface Field {
  name: string;
  min: number;
  max: number;
  names?: string[];
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const FIELDS: Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS },
  // 7 is Sunday too, as in most cron dialects.
  { name: 'day of week', min: 0, max: 7, names: DAYS },
];

const EXAMPLE = 'For example "0 6 * * 1-5" runs at 06:00 on weekdays.';

function valueOf(text: string, field: Field): number | undefined {
  if (/^\d+$/.test(text)) return Number(text);
  const i = field.names?.indexOf(text.toUpperCase()) ?? -1;
  if (i < 0) return undefined;
  return field === FIELDS[3] ? i + 1 : i;
}

function partProblem(part: string, field: Field): string | undefined {
  const [range = '', step, extra] = part.split('/');
  if (extra !== undefined || (step !== undefined && !/^\d+$/.test(step))) return `"${part}" has an invalid step; write it like */15.`;
  if (step !== undefined && Number(step) < 1) return `"${part}" has a step of 0; use 1 or more.`;
  if (range === '*') return undefined;
  const bounds = range.split('-');
  if (bounds.length > 2 || bounds.some((b) => b === '')) return `"${part}" is not a number, a range like 1-5, or *.`;
  const values = bounds.map((b) => valueOf(b, field));
  for (const [i, v] of values.entries()) {
    if (v === undefined) {
      const words = field.names ? ` or a name such as ${field.names[0]}` : '';
      return `"${bounds[i]}" is not a number${words}.`;
    }
    if (v < field.min || v > field.max) return `${v} is outside ${field.min}-${field.max}.`;
  }
  const [from, to] = values as [number, number | undefined];
  if (to !== undefined && to < from) return `the range ${range} goes backwards.`;
  return undefined;
}

/** What is wrong with a cron expression, in plain words, or undefined when it is valid. */
export function cronProblem(expression: string): string | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || expression.trim() === '') {
    return `The cron expression "${expression}" has ${expression.trim() === '' ? 0 : fields.length} field(s); it needs 5: minute, hour, day of month, month and day of week. ${EXAMPLE}`;
  }
  for (const [i, text] of fields.entries()) {
    const field = FIELDS[i] as Field;
    for (const part of text.split(',')) {
      const problem = partProblem(part, field);
      if (problem !== undefined) return `The ${field.name} field of "${expression}" is wrong: ${problem} ${EXAMPLE}`;
    }
  }
  return undefined;
}

/** What is wrong with a time zone name, or undefined when this server knows it. */
export function timezoneProblem(timezone: string): string | undefined {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return undefined;
  } catch {
    return `"${timezone}" is not a time zone this server knows. Use an IANA name such as UTC, Europe/London or Africa/Nairobi.`;
  }
}
