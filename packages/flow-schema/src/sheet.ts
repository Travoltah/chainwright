/**
 * Flows as a sheet for business testers (build plan 15.1): one row per step with the test, its sentence, channel,
 * what it does and the expected result. `cw export` writes these rows to an .xlsx file; `cw import` (15.1b) reads
 * them back into flows with plain-English steps.
 */
import { CHANNEL_LABELS, FLOW_ID_PATTERN, STEP_ID_PATTERN, type Channel, type Flow, type Step } from './schema.js';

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

/** A problem in a sheet, on a row as Excel numbers it (the header is row 1). */
export interface SheetProblem {
  row: number;
  message: string;
}

/** A test read from a sheet: a flow with plain-English steps, and the file name the sheet gave it, if any. */
export interface SheetTest {
  flow: Flow;
  /** The File cell's name part, when it ends in .flow.yaml. */
  file?: string;
  /** The File cell as written, such as flows/payments/cash-out.flow.yaml, when it ends in .flow.yaml. */
  source?: string;
  /** The sheet row the test starts on. */
  row: number;
}

const HEADINGS: Record<string, keyof SheetRow> = {
  test: 'test',
  'test id': 'testId',
  file: 'file',
  part: 'part',
  step: 'step',
  'step id': 'stepId',
  channel: 'channel',
  'what it does': 'does',
  'expected result': 'expected',
};

/** A flow id from a test's name: `Agent cash-out` -> `agent-cash-out`. */
export function flowIdFrom(name: string): string {
  const id = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/\.+/g, '.')
    .replace(/(^|\.)[-0-9.]+/g, '$1')
    .replace(/-+(\.|$)/g, '$1')
    .replace(/^[.-]+|[.-]+$/g, '');
  return id || 'imported-test';
}

/** A step id from a step's sentence: `The customer dials *123#` -> `the_customer_dials_123`. */
export function stepIdFrom(sentence: string): string {
  const id = sentence
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[_0-9]+|_+$/g, '')
    .slice(0, 40)
    .replace(/_+$/, '');
  return id || 'step';
}

const PARTS: Record<string, SheetPart> = { setup: 'Setup', steps: 'Steps', step: 'Steps', teardown: 'Teardown', cleanup: 'Teardown' };

/**
 * Tests from a sheet's rows (the first row is the header; columns are found by heading, in any order). Rows are
 * grouped into tests by Test id, or else by Test; a row with both empty belongs to the test above it. Every step is
 * plain English (name, intent, expected) for `cw author` to compile; Expected result becomes `expected`.
 */
export function sheetTests(rows: readonly (readonly string[])[]): { tests: SheetTest[]; problems: SheetProblem[] } {
  const problems: SheetProblem[] = [];
  const header = rows[0] ?? [];
  const col = new Map<keyof SheetRow, number>();
  header.forEach((h, i) => {
    const key = HEADINGS[h.trim().toLowerCase()];
    if (key && !col.has(key)) col.set(key, i);
  });
  const missing = ['Test', 'Step', 'Channel'].filter((h) => !col.has(HEADINGS[h.toLowerCase()] as keyof SheetRow));
  if (missing.length > 0) {
    problems.push({ row: 1, message: `The first row needs the headings ${missing.join(', ')}. A sheet from cw export has them all.` });
    return { tests: [], problems };
  }
  const cell = (r: readonly string[], key: keyof SheetRow): string => {
    const i = col.get(key);
    return i === undefined ? '' : (r[i] ?? '').trim();
  };

  interface Draft extends SheetTest {
    stepIds: Set<string>;
  }
  const drafts = new Map<string, Draft>();
  let current: Draft | undefined;
  rows.slice(1).forEach((r, n) => {
    const row = n + 2;
    if (r.every((c) => c.trim() === '')) return;
    const test = cell(r, 'test');
    const testId = cell(r, 'testId');
    if (test || testId) {
      const id = testId || flowIdFrom(test);
      if (!FLOW_ID_PATTERN.test(id)) {
        problems.push({ row, message: `Test id "${testId}" is not a flow id. Use lowercase words separated by dots or hyphens, such as payments.cash-out.` });
        current = undefined;
        return;
      }
      current = drafts.get(id);
      if (!current) {
        const source = cell(r, 'file').replace(/\\/g, '/');
        const file = source.split('/').pop() ?? '';
        current = { flow: { flow: test || id, id, tags: [], context: {}, setup: [], steps: [], teardown: [] }, row, stepIds: new Set() };
        if (/^[A-Za-z0-9][\w.-]*\.flow\.yaml$/.test(file)) Object.assign(current, { file, source });
        drafts.set(id, current);
      }
    } else if (!current) {
      problems.push({ row, message: 'This row has no Test. Name the test it belongs to in the Test column.' });
      return;
    }
    const sentence = cell(r, 'step');
    const does = cell(r, 'does');
    if (!sentence && !does) {
      problems.push({ row, message: 'This row has no Step. Write the step as a sentence in the Step column.' });
      return;
    }
    const channelWord = cell(r, 'channel');
    const channel = channelFromLabel(channelWord);
    if (!channel) {
      const words = Object.values(CHANNEL_LABELS).join(', ');
      problems.push({ row, message: channelWord ? `"${channelWord}" is not a channel. Use one of ${words}.` : `Say the step's channel: one of ${words}.` });
      return;
    }
    const partWord = cell(r, 'part');
    const part = partWord ? PARTS[partWord.toLowerCase()] : 'Steps';
    if (!part) {
      problems.push({ row, message: `"${partWord}" is not a part. Use Setup, Steps or Teardown, or leave it empty for Steps.` });
      return;
    }
    const givenId = cell(r, 'stepId');
    if (givenId && !STEP_ID_PATTERN.test(givenId)) {
      problems.push({ row, message: `Step id "${givenId}" is not a step id. Use lowercase letters, digits and underscores, starting with a letter, or leave it empty.` });
      return;
    }
    let id = givenId || stepIdFrom(sentence || does);
    if (current.stepIds.has(id)) {
      if (givenId) {
        problems.push({ row, message: `Step id "${givenId}" is used twice in ${current.flow.id}. Give each step its own id, or leave it empty.` });
        return;
      }
      let k = 2;
      while (current.stepIds.has(`${id}_${k}`)) k++;
      id = `${id}_${k}`;
    }
    current.stepIds.add(id);
    const expected = cell(r, 'expected');
    const step = {
      id,
      ...(sentence ? { name: sentence } : {}),
      channel,
      intent: does || sentence,
      ...(expected ? { expected } : {}),
    } as Step;
    const list = part === 'Setup' ? current.flow.setup : part === 'Teardown' ? current.flow.teardown : current.flow.steps;
    list.push(step);
  });

  const tests: SheetTest[] = [];
  for (const d of drafts.values()) {
    if (d.flow.steps.length === 0) {
      problems.push({ row: d.row, message: `${d.flow.id} has no rows in the Steps part, and a test needs at least one step.` });
      continue;
    }
    const { stepIds: _ids, ...test } = d;
    tests.push(test);
  }
  return { tests, problems };
}
