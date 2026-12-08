/**
 * Datasets from database queries for runs started through the API or a schedule (build plan 6.5b, ADR 0035):
 * each such flow's query runs once, before the run executes or is snapshotted, with the run's environment
 * (its env values, databases and secrets). Where the run is prepared, `prepareRun` leaves these flows without
 * rows; this fills them in.
 */
import {
  createDefaultAdapters,
  loadQueryRows,
  parseDatabases,
  secretNamesIn,
  type SecretProvider,
  type SuiteEntry,
  type SuiteProblem,
} from '@chainwright/engine';
import { isDataQuery } from '@chainwright/flow-schema';

export interface QueryRowsEnvironment {
  env?: Record<string, unknown>;
  databases?: unknown;
}

export interface ResolvedEntries {
  entries: SuiteEntry[];
  problems: SuiteProblem[];
}

/** True when some entry still needs its rows from a database query. */
export function needsQueryRows(entries: SuiteEntry[]): boolean {
  return entries.some((e) => e.rows === undefined && isDataQuery(e.flow.data));
}

/**
 * Runs the data query of every entry that has one and no rows yet, in order. An entry whose query fails (or
 * returns no rows, too many, or not the row asked for) becomes a problem, so the rest of the run still runs.
 * When `prepareRun` was asked for one row of such a flow it set `rowNumbers: [n]` before the rows were known;
 * only that row is kept.
 */
export async function resolveQueryRows(
  prepared: ResolvedEntries,
  environment: QueryRowsEnvironment,
  secretNames: string[],
  secretProvider: SecretProvider,
  signal?: AbortSignal,
): Promise<ResolvedEntries> {
  if (!needsQueryRows(prepared.entries)) return prepared;
  let databases: ReturnType<typeof parseDatabases>;
  try {
    databases = parseDatabases(environment.databases ?? {});
  } catch (e) {
    const message = `The data query cannot run: the environment's databases are not valid (${(e as Error).message})`;
    return {
      entries: prepared.entries.filter((e) => !isDataQuery(e.flow.data) || e.rows !== undefined),
      problems: [...prepared.problems, ...prepared.entries.filter((e) => isDataQuery(e.flow.data) && e.rows === undefined).map((e) => ({ file: e.file, message }))],
    };
  }

  const querying = prepared.entries.filter((e) => e.rows === undefined && isDataQuery(e.flow.data));
  const names = new Set([
    ...secretNames,
    ...querying.flatMap((e) => secretNamesIn(e.flow)),
    ...Object.values(databases).flatMap((d) => (d.passwordSecret ? [d.passwordSecret] : [])),
  ]);
  const secrets = await secretProvider.resolve([...names].sort());
  const adapters = createDefaultAdapters({ databases, secrets });
  const entries: SuiteEntry[] = [];
  const problems = [...prepared.problems];
  try {
    for (const entry of prepared.entries) {
      if (!querying.includes(entry)) {
        entries.push(entry);
        continue;
      }
      try {
        const rows = await loadQueryRows(entry.flow, {
          adapters,
          env: environment.env ?? {},
          secrets,
          missingSecretHint: (name) => secretProvider.missingHint(name),
          ...(signal ? { signal } : {}),
        });
        const wanted = entry.rowNumbers?.length === 1 ? entry.rowNumbers[0] : undefined;
        if (wanted !== undefined) {
          const row = rows[wanted - 1];
          if (!row) throw new Error(`row ${wanted} is out of range; the data query returned ${rows.length} row(s)`);
          entries.push({ ...entry, rows: [row], rowNumbers: [wanted] });
        } else {
          entries.push({ ...entry, rows, rowNumbers: rows.map((_, i) => i + 1) });
        }
      } catch (e) {
        problems.push({ file: entry.file, message: (e as Error).message });
      }
    }
  } finally {
    await adapters.close();
  }
  return { entries, problems };
}
