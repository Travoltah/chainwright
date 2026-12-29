/**
 * Flows as a sheet for business testers (build plan 15.1): one row per step with the test, its sentence, channel,
 * what it does and the expected result. `cw export` writes these rows to an .xlsx file; `cw import` (15.1b) reads
 * them back into flows with plain-English steps.
 */
import { CHANNEL_LABELS, type Channel, type Flow, type Step } from './schema.js';

/** The sheet's columns, in order, as their headings read. */
export const SHEET_COLUMNS = ['Test', 'Test id', 'File', 'Part', 'Step', 'Step id', 'Channel', 'What it does', 'Expected result'] as const;

/** Where a step is in its test. */
export type SheetPart = 'Setup' | 'Steps' | 'Teardown';

export interface SheetRow {
  /** The flow's name. */
  test: string;
  testId: string;
  /** The flow file, relative to where the export ran, with forward slashes. */
  file: string;
  part: SheetPart;
  /** The step's sentence (its `name`). */
  step: string;
  stepId: string;
  /** The channel as people say it: API, USSD, Web, ... */
  channel: string;
  /** The step's `intent`. */
  does: string;
  /** The step's `expected`, or else its checks in words. */
  expected: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** One check in words: `status is 200`, `body.ref exists`, `finalScreen contains Success`. */
export function describeCheck(path: string, expected: unknown): string {
  if (typeof expected === 'string') {
    const t = expected.trim();
    if (t === 'exists') return `${path} exists`;
    if (t === 'absent') return `${path} is absent`;
    const m = /^(contains|matches|not|eq|gt|gte|lt|lte):([\s\S]*)$/.exec(expected);
    if (m) {
      const value = m[1] === 'contains' || m[1] === 'matches' ? (m[2] ?? '') : (m[2] ?? '').trim();
      const words: Record<string, string> = { contains: 'contains', matches: 'matches', not: 'is not', eq: 'is', gt: 'is more than', gte: 'is at least', lt: 'is less than', lte: 'is at most' };
      return `${path} ${words[m[1] ?? 'eq']} ${value}`;
    }
  }
  return `${path} is ${text(expected)}`;
}

/** A step's checks in words, joined by "; ". Empty when it has none. */
export function describeChecks(step: Step): string {
  const checks = Object.entries(step.assert ?? {}).map(([path, expected]) => describeCheck(path, expected));
  const finalScreen = (step as { expect?: { finalScreen?: unknown } }).expect?.finalScreen;
  if (finalScreen !== undefined) checks.unshift(describeCheck('finalScreen', finalScreen));
  return checks.join('; ');
}

/** The channel as a sheet shows it, and back: `API` -> `api`. Unknown words give undefined. */
export function channelLabel(channel: Channel): string {
  return CHANNEL_LABELS[channel] ?? channel;
}
export function channelFromLabel(label: string): Channel | undefined {
  const t = label.trim().toLowerCase();
  return (Object.keys(CHANNEL_LABELS) as Channel[]).find((c) => c === t || CHANNEL_LABELS[c].toLowerCase() === t);
}

/** A flow's rows: setup, then the steps, then teardown. */
export function flowRows(flow: Flow, file: string): SheetRow[] {
  const parts: [SheetPart, Step[] | undefined][] = [
    ['Setup', flow.setup],
    ['Steps', flow.steps],
    ['Teardown', flow.teardown],
  ];
  return parts.flatMap(([part, steps]) =>
    (steps ?? []).map((s) => ({
      test: flow.flow,
      testId: flow.id,
      file: file.replace(/\\/g, '/'),
      part,
      step: s.name ?? '',
      stepId: s.id,
      channel: channelLabel(s.channel),
      does: s.intent ?? '',
      expected: s.expected ?? describeChecks(s),
    })),
  );
}

/** A row as the sheet's cells, in SHEET_COLUMNS order. */
export function rowCells(r: SheetRow): string[] {
  return [r.test, r.testId, r.file, r.part, r.step, r.stepId, r.channel, r.does, r.expected];
}
