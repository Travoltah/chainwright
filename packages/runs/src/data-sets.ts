/**
 * Data sets stored in the project (build plan 11.3b, ADR 0047) for runs started through the API, a schedule or a
 * pull request check. `prepareRun` leaves flows with `data: { set }` without rows; this copies the rows in when the
 * run starts, so changing the data set later never changes a run already started.
 */
import { poolUseOf, type SuiteEntry, type SuiteProblem } from '@chainwright/engine';
import { findPoolKeyProblems, isDataPool, isDataSetRef, type Flow } from '@chainwright/flow-schema';
import type { Db } from '@chainwright/store';

export interface ResolvedDataSets {
  entries: SuiteEntry[];
  problems: SuiteProblem[];
  /** Each data set read, by name, with the sha256 of its rows (for the run's `selection.dataSets`). */
  dataSets: Record<string, string>;
}

/** The stored data set a flow reads: `data: { set }`, or a pool (`data: { pool }`, whose rows are leased). */
function dataSetOf(flow: Flow): string | undefined {
  if (isDataSetRef(flow.data)) return flow.data.set;
  if (isDataPool(flow.data)) return flow.data.pool;
  return undefined;
}

/** True when some entry still needs its rows from a stored data set (or pool). */
export function needsDataSets(entries: SuiteEntry[]): boolean {
  return entries.some((e) => e.rows === undefined && dataSetOf(e.flow) !== undefined);
}

/**
 * Reads the data set of every entry that names one and has no rows yet. A data set that does not exist (or lacks
 * the row asked for) makes its flow a problem, so the rest of the run still runs. When `prepareRun` was asked for
 * one row it set `rowNumbers: [n]`; only that row is kept.
 */
/** The prepared run with its data set rows copied in and their hashes recorded in the selection. */
export async function withDataSets<T extends { entries: SuiteEntry[]; problems: SuiteProblem[]; selection: { dataSets?: Record<string, string> } }>(
  prepared: T,
  db: Db,
  project: { id: string; slug: string },
): Promise<T> {
  if (!needsDataSets(prepared.entries)) return prepared;
  const { entries, problems, dataSets } = await resolveDataSets(prepared, db, project);
  return { ...prepared, entries, problems, selection: { ...prepared.selection, dataSets } };
}

export async function resolveDataSets(
  prepared: { entries: SuiteEntry[]; problems: SuiteProblem[] },
  db: Db,
  project: { id: string; slug: string },
): Promise<ResolvedDataSets> {
  const wanted = [...new Set(prepared.entries.flatMap((e) => (e.rows === undefined ? (dataSetOf(e.flow) ?? []) : [])))];
  if (wanted.length === 0) return { ...prepared, dataSets: {} };
  const stored = await db
    .selectFrom('data_sets')
    .select(['name', 'rows', 'content_hash'])
    .where('project_id', '=', project.id)
    .where('name', 'in', wanted)
    .execute();
  const byName = new Map(stored.map((s) => [s.name, s]));

  const entries: SuiteEntry[] = [];
  const problems = [...prepared.problems];
  const dataSets: Record<string, string> = {};
  for (const entry of prepared.entries) {
    const name = dataSetOf(entry.flow);
    if (entry.rows !== undefined || name === undefined) {
      entries.push(entry);
      continue;
    }
    const pool = poolUseOf(entry.flow);
    const set = byName.get(name);
    if (!set) {
      problems.push({
        file: entry.file,
        message: `the ${pool ? 'pool' : 'data set'} "${name}" does not exist in project "${project.slug}". Upload it as a data set with PUT /v1/projects/${project.slug}/data-sets/${name}.`,
      });
      continue;
    }
    const rows = set.rows;
    if (pool) {
      // A pool flow gets every row; each of its `take` runs leases one when it starts (ADR 0047).
      const keyProblems = findPoolKeyProblems(rows, name);
      if (keyProblems.length > 0) problems.push({ file: entry.file, message: keyProblems.join(' ') });
      else if (rows.length === 0) problems.push({ file: entry.file, message: `the pool "${name}" has no rows to lease` });
      else entries.push({ ...entry, rows, rowNumbers: rows.map((_, i) => i + 1), pool });
      dataSets[name] = set.content_hash;
      continue;
    }
    const one = entry.rowNumbers?.length === 1 ? entry.rowNumbers[0] : undefined;
    if (one !== undefined) {
      const row = rows[one - 1];
      if (!row) {
        problems.push({ file: entry.file, message: `row ${one} is out of range; the data set "${name}" has ${rows.length} row(s)` });
        continue;
      }
      entries.push({ ...entry, rows: [row], rowNumbers: [one] });
    } else {
      entries.push({ ...entry, rows, rowNumbers: rows.map((_, i) => i + 1) });
    }
    dataSets[name] = set.content_hash;
  }
  return { entries, problems, dataSets };
}

/** Why a Temporal run cannot run a pool flow yet (build plan 11.4c). */
export const POOLS_NOT_IN_TEMPORAL =
  'runs through Temporal cannot lease rows from a pool yet. Run this flow with an API that runs flows in-process (CW_RUN_EXECUTOR=in-process) or with cw run.';

/** The prepared run with its pool flows moved to problems, for executors that cannot lease pool rows. */
export function withoutPools<T extends { entries: SuiteEntry[]; problems: SuiteProblem[] }>(prepared: T, message = POOLS_NOT_IN_TEMPORAL): T {
  const pooled = prepared.entries.filter((e) => e.pool !== undefined || isDataPool(e.flow.data));
  if (pooled.length === 0) return prepared;
  return {
    ...prepared,
    entries: prepared.entries.filter((e) => !pooled.includes(e)),
    problems: [...prepared.problems, ...pooled.map((e) => ({ file: e.file, message }))],
  };
}
