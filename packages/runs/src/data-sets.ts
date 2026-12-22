/**
 * Data sets stored in the project (build plan 11.3b, ADR 0047) for runs started through the API, a schedule or a
 * pull request check. `prepareRun` leaves flows with `data: { set }` without rows; this copies the rows in when the
 * run starts, so changing the data set later never changes a run already started.
 */
import type { SuiteEntry, SuiteProblem } from '@chainwright/engine';
import { isDataSetRef } from '@chainwright/flow-schema';
import type { Db } from '@chainwright/store';

export interface ResolvedDataSets {
  entries: SuiteEntry[];
  problems: SuiteProblem[];
  /** Each data set read, by name, with the sha256 of its rows (for the run's `selection.dataSets`). */
  dataSets: Record<string, string>;
}

/** True when some entry still needs its rows from a stored data set. */
export function needsDataSets(entries: SuiteEntry[]): boolean {
  return entries.some((e) => e.rows === undefined && isDataSetRef(e.flow.data));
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
  const wanted = [...new Set(prepared.entries.flatMap((e) => (e.rows === undefined && isDataSetRef(e.flow.data) ? [e.flow.data.set] : [])))];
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
    const data = entry.flow.data;
    if (entry.rows !== undefined || !isDataSetRef(data)) {
      entries.push(entry);
      continue;
    }
    const set = byName.get(data.set);
    if (!set) {
      problems.push({
        file: entry.file,
        message: `the data set "${data.set}" does not exist in project "${project.slug}". Upload it with PUT /v1/projects/${project.slug}/data-sets/${data.set}.`,
      });
      continue;
    }
    const rows = set.rows;
    const one = entry.rowNumbers?.length === 1 ? entry.rowNumbers[0] : undefined;
    if (one !== undefined) {
      const row = rows[one - 1];
      if (!row) {
        problems.push({ file: entry.file, message: `row ${one} is out of range; the data set "${data.set}" has ${rows.length} row(s)` });
        continue;
      }
      entries.push({ ...entry, rows: [row], rowNumbers: [one] });
    } else {
      entries.push({ ...entry, rows, rowNumbers: rows.map((_, i) => i + 1) });
    }
    dataSets[data.set] = set.content_hash;
  }
  return { entries, problems, dataSets };
}
