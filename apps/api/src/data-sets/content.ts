/**
 * What a data set holds (build plan 11.3b, ADR 0047): rows of text, numbers and true/false values, uploaded as
 * rows or as CSV, YAML or JSON text. Secret values are refused; `secret:<name>` references are kept.
 */
import { createHash } from 'node:crypto';
import {
  DATA_SET_NAME,
  DATA_SET_NAME_RULE,
  dataSecretNames,
  DatasetError,
  findDataSecretProblems,
  parseDatasetText,
  type DataRow,
} from '@chainwright/flow-schema';
import { z } from 'zod';
import type { FieldIssue } from '../validation.js';

/** The most rows a data set may have; each row is a separate flow run. */
export const MAX_DATA_SET_ROWS = 10_000;
/** The most a data set's rows may take as JSON. */
export const MAX_DATA_SET_BYTES = 1024 * 1024;

const Cell = z.union([z.string(), z.number(), z.boolean(), z.null()], { error: 'must be text, a number, true, false or empty' });

/** Request body for `PUT /v1/projects/:projectId/data-sets/:name`: the rows, or a file's text and its format. */
export const DataSetBody = z
  .strictObject(
    {
      rows: z.array(z.record(z.string(), Cell, { error: 'each row must be a set of column: value pairs' })).optional(),
      content: z.string().optional(),
      format: z.enum(['csv', 'yaml', 'json'], { error: 'format must be csv, yaml or json' }).optional(),
    },
    { error: 'A data set body has rows, or content with its format, only' },
  )
  .refine((b) => (b.rows !== undefined) !== (b.content !== undefined), { error: 'Give either rows or content (with format), not both and not neither' })
  .refine((b) => b.content === undefined || b.format !== undefined, { error: 'content needs a format: csv, yaml or json', path: ['format'] });
export type DataSetBody = z.infer<typeof DataSetBody>;

export interface CheckedDataSet {
  rows: DataRow[];
  columns: string[];
  hash: string;
  secretNames: string[];
}

export type DataSetCheck = { ok: true; value: CheckedDataSet } | { ok: false; code: 'invalid_request' | 'secret_value'; issues: FieldIssue[] };

/** True when `name` is a valid data set name. */
export function isDataSetName(name: string): boolean {
  return DATA_SET_NAME.test(name);
}
export { DATA_SET_NAME_RULE };

/** Parses and checks a data set: rows of plain values, within the limits, without secret values. */
export function checkDataSet(name: string, body: DataSetBody): DataSetCheck {
  let rows: DataRow[];
  if (body.rows !== undefined) {
    rows = body.rows;
  } else {
    try {
      rows = parseDatasetText(body.content ?? '', `${name}.${body.format ?? 'csv'}`);
    } catch (e) {
      if (!(e instanceof DatasetError)) throw e;
      return { ok: false, code: 'invalid_request', issues: [{ field: 'content', message: e.message }] };
    }
  }
  const issues: FieldIssue[] = [];
  if (rows.length === 0) issues.push({ field: 'rows', message: 'A data set needs at least one row' });
  if (rows.length > MAX_DATA_SET_ROWS) issues.push({ field: 'rows', message: `A data set has at most ${MAX_DATA_SET_ROWS} rows; this one has ${rows.length}. Split it into several data sets.` });
  rows.forEach((row, i) => {
    for (const [column, value] of Object.entries(row)) {
      if (value !== null && typeof value === 'object') {
        issues.push({ field: `rows.${i}.${column}`, message: `Row ${i + 1}: "${column}" must be text, a number, true, false or empty, not a list or a set of values` });
      }
    }
  });
  const bytes = Buffer.byteLength(JSON.stringify(rows));
  if (bytes > MAX_DATA_SET_BYTES) issues.push({ field: 'rows', message: `A data set holds at most 1 MB of rows; this one has ${(bytes / 1024 / 1024).toFixed(1)} MB. Split it into several data sets.` });
  if (issues.length > 0) return { ok: false, code: 'invalid_request', issues };

  const secrets = findDataSecretProblems(rows, `Data set ${name}`);
  if (secrets.length > 0) return { ok: false, code: 'secret_value', issues: secrets.map((p) => ({ field: `rows.${p.row}.${p.column}`, message: p.message })) };

  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const hash = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  return { ok: true, value: { rows, columns, hash, secretNames: dataSecretNames(rows) } };
}
