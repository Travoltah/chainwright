/**
 * The studio's test data pages (build plan 11.5, ADR 0047): data sets, the pools flows lease rows from, and the
 * leases runs hold. Turns the data set form into an API request and describes leases in plain words.
 */
import { noErrors, type FormErrors } from './forms.ts';

/** A data set as GET /v1/projects/:p/data-sets lists it. */
export interface DataSetSummary {
  id: string;
  name: string;
  rowCount: number;
  columns: string[];
  secrets: string[];
  hash: string;
  createdAt: string;
  updatedAt: string;
  /** Rows leased now by flows that use the data set as a pool. */
  leased: number;
}

export interface DataSetView extends DataSetSummary {
  rows: Record<string, unknown>[];
}

/** A pool row held by a run, as GET /v1/projects/:p/data-sets/:name/leases lists it. */
export interface PoolLeaseView {
  id: string;
  rowKey: string;
  rowLabel: string;
  runId: string;
  flowFile: string;
  leasedAt: string;
  expiresAt: string;
  expired: boolean;
}

export const DATA_SET_FORMATS = ['csv', 'yaml', 'json'] as const;
export type DataSetFormat = (typeof DATA_SET_FORMATS)[number];

/** The same rule as the API's: a letter or digit, then letters, digits, dots, dashes and underscores. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export interface DataSetForm {
  name: string;
  format: string;
  content: string;
}

/** The PUT body for the form, or the problems to show next to its fields. */
export function dataSetBody(form: DataSetForm, creating: boolean): { body?: { content: string; format: DataSetFormat }; errors: FormErrors } {
  const errors = noErrors();
  const name = form.name.trim();
  if (creating && name === 'new') errors.fields['name'] = 'The studio uses "new" for its own pages. Choose another name.';
  else if (!NAME.test(name)) errors.fields['name'] = 'Use letters, digits, dots, dashes and underscores, starting with a letter or digit, for example agents.';
  const format = DATA_SET_FORMATS.find((f) => f === form.format);
  if (!format) errors.fields['format'] = 'Choose CSV, YAML or JSON.';
  if (form.content.trim() === '') errors.fields['content'] = 'Paste the rows: for CSV, a header line with the column names, then one line per row.';
  if (Object.keys(errors.fields).length > 0 || !format) return { errors };
  return { body: { content: form.content, format }, errors };
}

/** The rows as CSV, for editing a data set in the form. Cells with commas, quotes or line breaks are quoted. */
export function rowsAsCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const cell = (v: unknown): string => {
    const text = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.map(cell).join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\n');
}

/** A cell as the rows table shows it: secret references by name, empty cells as a dash. */
export function showCell(value: unknown): string {
  if (value === null || value === undefined || value === '') return '–';
  return String(value);
}

/** "for 3 min", "for 1 h 5 min": how long a lease has been held. */
export function heldFor(leasedAt: string, now: Date = new Date()): string {
  const ms = Math.max(0, now.getTime() - new Date(leasedAt).getTime());
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'for less than a minute';
  if (minutes < 60) return `for ${minutes} min`;
  const rest = minutes % 60;
  return `for ${Math.floor(minutes / 60)} h${rest > 0 ? ` ${rest} min` : ''}`;
}

/** What the lease means for other runs, in plain words. */
export function leaseState(lease: PoolLeaseView): string {
  return lease.expired
    ? 'Expired: its run stopped renewing it, so the next run that needs a row takes it over.'
    : 'Held: renewed every minute while its run goes on, and released after its cleanup steps.';
}
