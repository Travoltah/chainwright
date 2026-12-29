/**
 * Runs several flows as one suite, sharing adapters (and database pools): one after another, or up to
 * `parallelFlows` at the same time when the run asks for it (ADR 0036).
 * Behaviour is documented in docs/architecture/engine.md ("Suites").
 */
import type { DataRow, Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import { combineStatus, runFlowForRows, type DatasetRunOptions, type DatasetRunResult, type RowEvent, type RowRef } from './dataset-runner.js';
import { newSeed } from './generate.js';
import { LocalPoolLeaser, type PoolLeaser, type PoolUse } from './pool.js';
import { runFlow, type RunEvent, type RunResult, type RunStatus } from './runner.js';

/** The most flows a suite may run at the same time (`parallelFlows`). */
export const MAX_PARALLEL_FLOWS = 16;

export interface SuiteEntry {
  /** Where the flow came from, shown in output and reports. */
  file: string;
  flow: Flow;
  /** Data rows; when present the flow runs once per row. */
  rows?: DataRow[];
  rowNumbers?: number[];
  /** How many of the rows may run at the same time (the flow's parallelRows). Default 1. */
  rowConcurrency?: number;
  /** Lease rows from a pool (ADR 0047); `rows` are then every row of the pool. */
  pool?: PoolUse;
}

/** A flow file that could not be run (invalid, unreadable dataset). It makes the suite fail. */
export interface SuiteProblem {
  file: string;
  message: string;
}

export interface SuiteFlowResult {
  file: string;
  flowId: string;
  flowName: string;
  /** The flow's `requirement`, such as JIRA:PAY-412 or TestRail:C12, when it has one. */
  requirement?: string;
  status: RunStatus;
  durationMs: number;
  result: RunResult | DatasetRunResult;
}

export interface SuiteRunResult {
  name: string;
  status: RunStatus;
  startedAt: string;
  durationMs: number;
  flows: SuiteFlowResult[];
  problems: SuiteProblem[];
  /** Files not run because --fail-fast stopped the suite. */
  notRun: string[];
  /** The seed of every `${gen.*}` value in the suite (ADR 0047); `cw run --seed` with it gives the same values. */
  seed?: string;
}

export type SuiteEvent =
  | { type: 'flow:start'; index: number; total: number; entry: SuiteEntry }
  | { type: 'flow:end'; index: number; total: number; result: SuiteFlowResult };

/** The suite entry an event belongs to: its place in the suite and its file. */
export interface FlowRef {
  index: number;
  file: string;
  flowId: string;
}

export interface SuiteRunOptions extends Omit<DatasetRunOptions, 'rowNumbers' | 'concurrency' | 'onEvent' | 'onRow'> {
  name?: string;
  /**
   * How many flows may run at the same time. Default 1: one after another. Each flow's rows still follow its own
   * rowConcurrency, so up to parallelFlows × rowConcurrency runs can be in progress at once.
   */
  parallelFlows?: number;
  /** Receives every step event, with its row and its flow (flows that run together interleave their events). */
  onEvent?: (event: RunEvent, row: RowRef | undefined, flow: FlowRef) => void;
  onRow?: (event: RowEvent, flow: FlowRef) => void;
  /** Stop after the first flow that fails; remaining flows are listed as not run. */
  failFast?: boolean;
  /** Problems found while preparing the suite; they are reported and make it fail. */
  problems?: SuiteProblem[];
  onFlow?: (event: SuiteEvent) => void;
  /**
   * Who leases pool rows for every flow of the suite, so parallel flows never hold the same row. Default: a
   * {@link LocalPoolLeaser} for this suite.
   */
  leaser?: PoolLeaser;
}

export async function runSuite(entries: SuiteEntry[], options: SuiteRunOptions = {}): Promise<SuiteRunResult> {
  const { name = 'chainwright', failFast = false, problems = [], onFlow, onEvent, onRow, parallelFlows = 1, leaser = new LocalPoolLeaser(), ...runOptions } = options;
  const ownsAdapters = runOptions.adapters === undefined;
  const adapters = runOptions.adapters ?? createDefaultAdapters({ secrets: runOptions.secrets });
  const startedAt = new Date();
  const seed = runOptions.seed ?? newSeed();
  /** Results by suite position, so they stay in suite order whichever flow ends first. */
  const results: (SuiteFlowResult | undefined)[] = [];
  let stopped = false;
  let thrown = false;

  const runEntry = async (index: number): Promise<void> => {
    const entry = entries[index] as SuiteEntry;
    const ref: FlowRef = { index, file: entry.file, flowId: entry.flow.id };
    onFlow?.({ type: 'flow:start', index, total: entries.length, entry });
    const shared = { ...runOptions, adapters, seed, file: entry.file };
    const result = entry.rows
      ? await runFlowForRows(entry.flow, entry.rows, {
          ...shared,
          rowNumbers: entry.rowNumbers,
          concurrency: entry.rowConcurrency,
          ...(entry.pool ? { pool: entry.pool, leaser, holder: entry.file } : {}),
          ...(onEvent ? { onEvent: (e: RunEvent, row?: RowRef) => onEvent(e, row, ref) } : {}),
          ...(onRow ? { onRow: (e: RowEvent) => onRow(e, ref) } : {}),
        })
      : await runFlow(entry.flow, { ...shared, ...(onEvent ? { onEvent: (e: RunEvent) => onEvent(e, undefined, ref) } : {}) });
    const flowResult: SuiteFlowResult = {
      file: entry.file,
      flowId: entry.flow.id,
      flowName: entry.flow.flow,
      ...(entry.flow.requirement ? { requirement: entry.flow.requirement } : {}),
      status: result.status,
      durationMs: result.durationMs,
      result,
    };
    results[index] = flowResult;
    onFlow?.({ type: 'flow:end', index, total: entries.length, result: flowResult });
    if (failFast && result.status === 'failed') stopped = true;
  };

  try {
    // Each worker takes the next flow that has not started. After a cancellation, a fail-fast failure or an
    // error no flow starts; the flows still running finish first (and an error is passed on after them).
    const limit = Math.max(1, Math.min(Math.floor(parallelFlows), entries.length));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < entries.length && !stopped && !thrown && !runOptions.signal?.aborted) {
        try {
          await runEntry(next++);
        } catch (e) {
          thrown = true;
          throw e;
        }
      }
    };
    const ended = await Promise.allSettled(Array.from({ length: limit }, worker));
    const failure = ended.find((e): e is PromiseRejectedResult => e.status === 'rejected');
    if (failure) throw failure.reason;
  } finally {
    if (ownsAdapters) await adapters.close();
  }

  const flows = results.filter((r): r is SuiteFlowResult => r !== undefined);
  // Files not started, in suite order.
  const notRun = entries.filter((_, i) => results[i] === undefined).map((e) => e.file);
  const status: RunStatus = problems.length > 0 ? 'failed' : combineStatus(flows.map((f) => f.status));
  return {
    name,
    status,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    flows,
    problems,
    notRun,
    seed,
  };
}
