/**
 * Datasets: rows of test data a flow runs once per row.
 * File formats: CSV (header row + rows), YAML or JSON (a list of rows, or a map of named lists
 * selected with "#name"). Documented in docs/guides/test-data.md.
 */
import { parse as parseYaml } from 'yaml';
import { collectPaths, findTemplates, parseExpression } from './expression.js';
import type { Flow } from './schema.js';

export type DataRow = Record<string, unknown>;

export class DatasetError extends Error {
  override name = 'DatasetError';
}

/** Splits "datasets/subscribers.yaml#active_wallet" into the file and the named set. */
export function splitDataRef(ref: string): { file: string; selector?: string } {
  const hash = ref.lastIndexOf('#');
  if (hash < 0) return { file: ref };
  const selector = ref.slice(hash + 1).trim();
  return selector ? { file: ref.slice(0, hash), selector } : { file: ref.slice(0, hash) };
}

/** Parses CSV text with a header row (RFC 4180: quoted fields, "" escapes, commas and line breaks in quotes). */
export function parseCsv(text: string): DataRow[] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  let i = 0;
  const endField = (): void => {
    fields.push(field);
    field = '';
  };
  const endRecord = (): void => {
    endField();
    if (!(fields.length === 1 && fields[0] === '')) records.push({ line: recordLine, fields });
    fields = [];
    recordLine = line;
  };

  while (i < src.length) {
    const c = src.charAt(i);
    if (quoted) {
      if (c === '"') {
        if (src.charAt(i + 1) === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        if (c === '\n') line++;
        field += c;
      }
      i++;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
    } else if (c === ',') {
      endField();
    } else if (c === '\r' && src.charAt(i + 1) === '\n') {
      line++;
      endRecord();
      i++;
    } else if (c === '\n') {
      line++;
      endRecord();
    } else {
      field += c;
    }
    i++;
  }
  if (quoted) throw new DatasetError(`CSV line ${recordLine}: a quoted value is not closed`);
  if (field !== '' || fields.length > 0) endRecord();

  const [header, ...rows] = records;
  if (!header) throw new DatasetError('The CSV file is empty; it needs a header row and at least one data row');
  const columns = header.fields.map((h) => h.trim());
  columns.forEach((name, idx) => {
    if (!name) throw new DatasetError(`CSV header column ${idx + 1} has no name`);
    if (columns.indexOf(name) !== idx) throw new DatasetError(`CSV header has the column "${name}" twice`);
  });
  if (rows.length === 0) throw new DatasetError('The CSV file has a header but no data rows');
  return rows.map(({ line: at, fields: values }) => {
    if (values.length !== columns.length) {
      throw new DatasetError(`CSV line ${at} has ${values.length} value(s) but the header has ${columns.length} column(s)`);
    }
    return Object.fromEntries(columns.map((name, idx) => [name, values[idx]]));
  });
}

function asRows(value: unknown, where: string): DataRow[] {
  if (!Array.isArray(value)) throw new DatasetError(`${where} must be a list of rows`);
  if (value.length === 0) throw new DatasetError(`${where} has no rows`);
  value.forEach((row, idx) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new DatasetError(`${where}: row ${idx + 1} must be a set of name: value pairs`);
    }
  });
  return value as DataRow[];
}

/**
 * Parses a dataset file's text. `fileName` decides the format (.csv, .json, .yaml/.yml).
 * `selector` picks a named list from a YAML or JSON map of lists.
 */
export function parseDatasetText(text: string, fileName: string, selector?: string): DataRow[] {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.csv')) {
    if (selector) throw new DatasetError(`CSV files have no named sets; remove "#${selector}"`);
    return parseCsv(text);
  }
  if (!/\.(ya?ml|json)$/.test(lower)) {
    throw new DatasetError(`Unsupported dataset file type for ${fileName}. Use .csv, .yaml, .yml or .json`);
  }
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new DatasetError(`${fileName} is not valid YAML or JSON: ${(e as Error).message.split('\n')[0]}`);
  }
  if (Array.isArray(doc)) {
    if (selector) throw new DatasetError(`${fileName} is a single list of rows; remove "#${selector}"`);
    return asRows(doc, fileName);
  }
  if (doc !== null && typeof doc === 'object') {
    const sets = doc as Record<string, unknown>;
    const names = Object.keys(sets);
    if (!selector) {
      throw new DatasetError(`${fileName} has named sets (${names.join(', ')}); pick one with "#name", e.g. ${fileName}#${names[0] ?? 'name'}`);
    }
    if (!Object.hasOwn(sets, selector)) {
      throw new DatasetError(`${fileName} has no set named "${selector}" (available: ${names.join(', ')})`);
    }
    return asRows(sets[selector], `${fileName}#${selector}`);
  }
  throw new DatasetError(`${fileName} must contain a list of rows or named lists of rows`);
}

/** A readable name for a row: its _label column if present, else "row N" (1-based). */
export function rowLabel(row: DataRow, index: number): string {
  const label = row['_label'];
  return typeof label === 'string' && label.trim() ? label.trim() : `row ${index + 1}`;
}

/** A pool row's identity (ADR 0047): its `_key` column, else its 1-based position. */
export function poolRowKey(row: DataRow, index: number): string {
  const key = row['_key'];
  return typeof key === 'string' || typeof key === 'number' ? String(key).trim() || String(index + 1) : String(index + 1);
}

/** Problems with a pool's `_key` column: keys used by more than one row. Empty when every row's key is its own. */
export function findPoolKeyProblems(rows: DataRow[], pool: string): string[] {
  const seen = new Map<string, number>();
  const problems: string[] = [];
  rows.forEach((row, i) => {
    const key = poolRowKey(row, i);
    const first = seen.get(key);
    if (first === undefined) seen.set(key, i + 1);
    else problems.push(`Pool ${pool}: rows ${first} and ${i + 1} have the same _key "${key}". Each row of a pool needs its own _key, since a lease holds one key.`);
  });
  return problems;
}

/** The data columns a flow reads through ${data.name} (order not significant). */
export function referencedDataKeys(flow: Flow): string[] {
  const keys = new Set<string>();
  const visit = (value: unknown, key?: string): void => {
    if (key === 'extract') return;
    if (typeof value === 'string') {
      if (!value.includes('${')) return;
      try {
        for (const t of findTemplates(value)) {
          for (const segments of collectPaths(parseExpression(t.source))) {
            if (segments[0] === 'data' && typeof segments[1] === 'string') keys.add(segments[1]);
          }
        }
      } catch {
        // Expression errors are reported by validateFlow.
      }
    } else if (Array.isArray(value)) {
      value.forEach((v) => visit(v));
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit([...flow.setup, ...flow.steps, ...flow.teardown]);
  return [...keys];
}

export interface MissingDataKey {
  row: number;
  label: string;
  key: string;
}

export function describeMissingDataKey(m: MissingDataKey): string {
  const who = m.label === `row ${m.row}` ? `Row ${m.row}` : `Row ${m.row} (${m.label})`;
  return `${who} has no "${m.key}", which the steps read as \${data.${m.key}}`;
}

/** Rows (1-based) that lack a column the flow reads. Values from `defaults` count as present. */
export function findMissingDataKeys(
  rows: DataRow[],
  keys: string[],
  defaults: DataRow = {},
): MissingDataKey[] {
  const missing: MissingDataKey[] = [];
  rows.forEach((row, idx) => {
    for (const key of keys) {
      if (!Object.hasOwn(row, key) && !Object.hasOwn(defaults, key)) {
        missing.push({ row: idx + 1, label: rowLabel(row, idx), key });
      }
    }
  });
  return missing;
}
