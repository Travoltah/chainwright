/**
 * The usage ledger (ADR 0024): calls, tokens and cost per UTC day, project and model, for the dashboard. Kept in
 * `<data dir>/ledger.json` (written through a temporary file), or in memory without a data directory. Keeps
 * 400 days.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface LedgerRow {
  day: string;
  project: string;
  model: string;
  calls: number;
  /** Answered from the cache: no provider call, no tokens. */
  cachedCalls: number;
  /** Calls that failed or were refused. */
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** US dollars; 0 for models without a price. */
  cost: number;
}

export interface LedgerEntry {
  time: Date;
  project: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  cached?: boolean;
  failed?: boolean;
}

export interface Ledger {
  record(entry: LedgerEntry): Promise<void>;
  /** Rows for days from `from` to `to` (inclusive, `YYYY-MM-DD`). */
  rows(from: string, to: string): LedgerRow[];
}

type Rows = Record<string, LedgerRow>;

function add(rows: Rows, e: LedgerEntry): void {
  const day = e.time.toISOString().slice(0, 10);
  const key = `${day}|${e.project}|${e.model}`;
  const row = (rows[key] ??= { day, project: e.project, model: e.model, calls: 0, cachedCalls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, cost: 0 });
  row.calls += 1;
  if (e.cached) row.cachedCalls += 1;
  if (e.failed) row.failedCalls += 1;
  row.inputTokens += e.inputTokens ?? 0;
  row.outputTokens += e.outputTokens ?? 0;
  row.cost += e.cost ?? 0;
}

const select = (rows: Rows, from: string, to: string): LedgerRow[] =>
  Object.values(rows)
    .filter((r) => r.day >= from && r.day <= to)
    .sort((a, b) => a.day.localeCompare(b.day) || a.project.localeCompare(b.project) || a.model.localeCompare(b.model));

export function memoryLedger(): Ledger {
  const rows: Rows = {};
  return {
    record: async (e) => add(rows, e),
    rows: (from, to) => select(rows, from, to),
  };
}

export async function fileLedger(path: string): Promise<Ledger> {
  let rows: Rows = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (parsed && typeof parsed === 'object') rows = parsed as Rows;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`The usage ledger ${path} cannot be read (${(e as Error).message}). Fix or delete it; deleting it clears the usage history.`);
    }
  }
  await mkdir(dirname(path), { recursive: true });
  let writing = Promise.resolve();
  const save = async (): Promise<void> => {
    const oldest = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    for (const [key, row] of Object.entries(rows)) if (row.day < oldest) delete rows[key];
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(rows));
    await rename(tmp, path);
  };
  return {
    record: (e) => {
      add(rows, e);
      writing = writing.then(save, save);
      return writing;
    },
    rows: (from, to) => select(rows, from, to),
  };
}
