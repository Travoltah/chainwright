/**
 * Datasets read from a database when a run starts (`data: { query, connection, params }`; build plan 6.5).
 * Behaviour is documented in docs/architecture/engine.md ("Datasets from a query").
 */
import { isDataQuery, isReadStatement, MAX_QUERY_ROWS, type DataRow, type Flow, type Step } from '@chainwright/flow-schema';
import type { AdapterRegistry } from './adapters/registry.js';
import { RunContext } from './context.js';
import { EngineError } from './errors.js';
import { Masker } from './mask.js';

export interface QueryDatasetOptions {
  adapters: AdapterRegistry;
  env?: Record<string, unknown>;
  secrets?: Record<string, string>;
  /** How to provide a secret that is missing. Default: set CW_SECRET_<NAME>. */
  missingSecretHint?: (name: string) => string;
  /** Default 30 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Runs the flow's data query and returns its rows, one per result row. Throws an EngineError, in words meant for
 * people, when the flow's data is not a query, the query is not a SELECT, it fails, or it returns no rows or more
 * than MAX_QUERY_ROWS.
 */
export async function loadQueryRows(flow: Flow, options: QueryDatasetOptions): Promise<DataRow[]> {
  const source = flow.data;
  if (!isDataQuery(source)) throw new EngineError(`Flow ${flow.id} does not read its dataset from a database query`);
  if (!isReadStatement(source.query)) throw new EngineError('A data query reads rows: start it with SELECT (or WITH ... SELECT)');
  const adapter = options.adapters.get('db');
  if (!adapter) throw new EngineError('The data query needs the Database channel, which is not set up here');

  const ctx = new RunContext(options.env ?? {}, options.secrets ?? {}, {}, flow.context, options.missingSecretHint);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const stop = (): void => controller.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  let rows: unknown;
  try {
    const step = {
      id: 'data',
      channel: 'db',
      query: source.query,
      ...(source.connection !== undefined ? { connection: source.connection } : {}),
      params: ctx.interpolate(source.params ?? {}),
    } as Step;
    const output = await adapter.execute(step, {
      signal: controller.signal,
      timeoutMs,
      runId: `dataset:${flow.id}`,
      env: options.env ?? {},
      log: () => undefined,
    });
    rows = output.data['rows'];
  } catch (e) {
    const message = controller.signal.aborted && !options.signal?.aborted ? `it took longer than ${timeoutMs / 1000} s` : (e as Error).message;
    throw new EngineError(`The data query failed: ${new Masker(Object.values(options.secrets ?? {})).mask(message)}`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
  }

  const list = Array.isArray(rows) ? (rows as DataRow[]) : [];
  if (list.length === 0) throw new EngineError('The data query returned no rows, so there is nothing to run. Check the query and the data it reads');
  if (list.length > MAX_QUERY_ROWS) {
    throw new EngineError(`The data query returned ${list.length} rows; a dataset can have at most ${MAX_QUERY_ROWS}. Narrow it with WHERE or LIMIT`);
  }
  return list;
}
