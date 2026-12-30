/**
 * Stored run results, shared by the API's in-process executor and the orchestrator's activities: how a step
 * result becomes a run_steps row, the run summary, and the run's JUnit report rebuilt from stored rows.
 */
import {
  BINARY_EVIDENCE,
  combineStatus,
  toJUnitXml,
  type DatasetRunResult,
  type Evidence,
  type RunResult,
  type StepResult,
  type SuiteFlowResult,
  type SuiteRunResult,
} from '@chainwright/engine';
import { poolRowKey, type DataRow, type Flow } from '@chainwright/flow-schema';
import type { Db, RunFlow, RunFlowPool, RunStep } from '@chainwright/store';
import { sql, type Transaction } from 'kysely';
import type { Database } from '@chainwright/store';
import { fileContentType, withoutStorage } from './artifacts.js';
import { RUN_EVENTS_CHANNEL, type RunProblem, type SuiteRunOutput } from './workflow-api.js';

/** Evidence as stored without evidence storage: binary files (screenshots, videos, traces) are left out. */
export function storedEvidence(evidence: Evidence[]): Record<string, unknown>[] {
  return evidence.map((e) =>
    BINARY_EVIDENCE.has(e.kind)
      ? { kind: e.kind, label: e.label, contentType: fileContentType(e), content: '', omitted: withoutStorage(e.kind) }
      : { ...e },
  );
}

export interface StepPlace {
  runId: string;
  /** Position within the whole run. */
  position: number;
  flowId: string;
  file: string | null;
  rowNumber: number | null;
  rowLabel: string | null;
  startedAt: Date;
  /** Orchestrated runs: the flow run and the step's position within it. */
  runFlowId?: string;
  flowStep?: number;
}

/** The run_steps row for a (masked) step result. Pass `evidence` from storeEvidence() when files were uploaded. */
export function stepRow(result: StepResult, place: StepPlace, evidence: Record<string, unknown>[] = storedEvidence(result.evidence)) {
  return {
    run_id: place.runId,
    position: place.position,
    flow_id: place.flowId,
    flow_file: place.file,
    row_number: place.rowNumber,
    row_label: place.rowLabel,
    phase: result.phase,
    step_id: result.id,
    label: result.label ?? null,
    channel: result.channel,
    status: result.status,
    attempts: result.attempts,
    started_at: place.startedAt,
    duration_ms: Math.round(result.durationMs),
    message: result.message ?? null,
    outputs: JSON.stringify({ assertions: result.assertions, extracted: result.extracted, ...(result.heal ? { heal: result.heal } : {}), ...(result.visual ? { visual: result.visual } : {}) }),
    evidence: JSON.stringify(evidence),
    run_flow_id: place.runFlowId ?? null,
    flow_step: place.flowStep ?? null,
  };
}

/** Where a run's recordings came from: a flow (or one data row of it), and its flow run when orchestrated. */
export interface RecordingPlace {
  runId: string;
  flowId: string;
  file: string | null;
  rowNumber: number | null;
  rowLabel: string | null;
  runFlowId?: string;
}

/** The run_recordings row for a run's browser videos and traces (ADR 0038). Pass `evidence` from storeEvidence(). */
export function recordingRow(place: RecordingPlace, evidence: Record<string, unknown>[]) {
  return {
    run_id: place.runId,
    run_flow_id: place.runFlowId ?? null,
    flow_id: place.flowId,
    flow_file: place.file,
    row_number: place.rowNumber,
    row_label: place.rowLabel,
    evidence: JSON.stringify(evidence),
  };
}

/** Tells API instances listening on RUN_EVENTS_CHANNEL that the run's stored events changed (sent on commit). */
export async function notifyRun(db: Db | Transaction<Database>, runId: string): Promise<void> {
  await sql`select pg_notify(${RUN_EVENTS_CHANNEL}, ${runId})`.execute(db);
}

/** A compact, masked overview of the run, kept in `runs.summary`. */
export function summarise(suite: SuiteRunResult): Record<string, unknown> {
  const steps: StepResult[] = suite.flows.flatMap((f) => ('rows' in f.result ? f.result.rows.flatMap((r) => r.result.steps) : f.result.steps));
  const count = (s: StepResult['status']): number => steps.filter((x) => x.status === s).length;
  return {
    name: suite.name,
    status: suite.status,
    startedAt: suite.startedAt,
    durationMs: suite.durationMs,
    steps: {
      total: steps.length,
      passed: count('passed'),
      failed: count('failed'),
      error: count('error'),
      skipped: count('skipped'),
      notCompiled: count('not_compiled'),
      // Passed steps that went on with a healed target (`heal: use`, ADR 0048); they count as passed too.
      healed: steps.filter((x) => x.status === 'passed' && x.heal?.used).length,
    },
    flows: suite.flows.map((f) => ({
      file: f.file,
      flowId: f.flowId,
      flowName: f.flowName,
      ...(f.requirement ? { requirement: f.requirement } : {}),
      status: f.status,
      durationMs: f.durationMs,
      ...('rows' in f.result
        ? {
            rows: f.result.rows.map((r) => ({
              row: r.row,
              label: r.label,
              status: r.result.status,
              // The pool row the run leased, or why it got none (ADR 0047).
              ...(r.lease ? { lease: r.lease } : {}),
              ...(r.result.error ? { error: r.result.error } : {}),
            })),
          }
        : {}),
    })),
    problems: suite.problems,
    notRun: suite.notRun,
    ...(suite.seed !== undefined ? { seed: suite.seed } : {}),
  };
}

function storedStep(s: RunStep): StepResult {
  const outputs = s.outputs as { assertions?: StepResult['assertions']; extracted?: Record<string, unknown>; heal?: StepResult['heal']; visual?: StepResult['visual'] };
  const result: StepResult = {
    id: s.step_id,
    phase: s.phase,
    channel: s.channel as StepResult['channel'],
    status: s.status,
    attempts: s.attempts,
    durationMs: s.duration_ms,
    assertions: outputs.assertions ?? [],
    extracted: outputs.extracted ?? {},
    evidence: s.evidence as Evidence[],
  };
  if (s.label !== null) result.label = s.label;
  if (s.message !== null) result.message = s.message;
  if (outputs.heal) result.heal = outputs.heal;
  if (outputs.visual) result.visual = outputs.visual;
  return result;
}

function flowResult(flow: Flow, steps: StepResult[], startedAt: string): RunResult {
  const status = steps.some((r) => r.status === 'failed' || r.status === 'error')
    ? 'failed'
    : steps.some((r) => r.status === 'not_compiled')
      ? 'incomplete'
      : 'passed';
  return { flowId: flow.id, flowName: flow.flow, status, startedAt, durationMs: steps.reduce((t, s) => t + s.durationMs, 0), steps };
}

/**
 * The suite result of an orchestrated run, rebuilt from run_flows and run_steps, for the summary and JUnit report.
 * Flow runs that never ran (fail-fast, cancellation) are listed as not run.
 */
export async function storedSuite(db: Db, runId: string, name: string, problems: RunProblem[]): Promise<SuiteRunResult> {
  const run = await db.selectFrom('runs').select(['started_at', 'queued_at', 'selection']).where('id', '=', runId).executeTakeFirstOrThrow();
  const seed = (run.selection as { seed?: unknown }).seed;
  const flowRuns = await db.selectFrom('run_flows').selectAll().where('run_id', '=', runId).orderBy('position').execute();
  const steps = await db.selectFrom('run_steps').selectAll().where('run_id', '=', runId).orderBy('position').execute();
  const startedAt = (run.started_at ?? run.queued_at).toISOString();

  const flows: SuiteFlowResult[] = [];
  const notRun: string[] = [];
  // Rows of one flow are consecutive flow runs with the same file; so are the runs of a pool flow (ADR 0047).
  const hasRows = (f: RunFlow | undefined): boolean => f !== undefined && (f.row_number !== null || f.pool !== null);
  for (let i = 0; i < flowRuns.length; ) {
    const first = flowRuns[i];
    if (!first) break;
    const group = [first];
    while (hasRows(first) && flowRuns[i + group.length]?.file === first.file && hasRows(flowRuns[i + group.length])) {
      const next = flowRuns[i + group.length];
      if (!next) break;
      group.push(next);
    }
    i += group.length;
    const flow = first.flow as unknown as Flow;
    // A pool run that got no row ran no step but has a result: its error.
    const ran = group.filter((g) => g.error !== null || steps.some((s) => s.run_flow_id === g.id));
    if (ran.length === 0) {
      notRun.push(first.file);
      continue;
    }
    const resultOf = (id: string): RunResult => flowResult(flow, steps.filter((s) => s.run_flow_id === id).map(storedStep), startedAt);
    if (!hasRows(first)) {
      const result = resultOf(first.id);
      flows.push({ file: first.file, flowId: flow.id, flowName: flow.flow, ...(flow.requirement ? { requirement: flow.requirement } : {}), status: result.status, durationMs: result.durationMs, result });
    } else {
      const rows = ran.map((g) => {
        const row = g.row_number ?? 0;
        const result: RunResult =
          g.error !== null ? { flowId: flow.id, flowName: flow.flow, status: 'failed', startedAt, durationMs: 0, steps: [], error: g.error } : resultOf(g.id);
        const pool = g.pool as RunFlowPool | null;
        // The pool row the run leased (ADR 0047).
        const lease = pool && row > 0 ? { lease: { pool: pool.name, key: poolRowKey((g.row_data ?? {}) as DataRow, row - 1) } } : {};
        return { row, label: g.row_label ?? `row ${row}`, result, ...lease };
      });
      const dataset: DatasetRunResult = {
        flowId: flow.id,
        flowName: flow.flow,
        status: combineStatus(rows.map((r) => r.result.status)),
        startedAt,
        durationMs: rows.reduce((t, r) => t + r.result.durationMs, 0),
        rows,
      };
      flows.push({ file: first.file, flowId: flow.id, flowName: flow.flow, ...(flow.requirement ? { requirement: flow.requirement } : {}), status: dataset.status, durationMs: dataset.durationMs, result: dataset });
    }
  }

  const status = problems.length > 0 ? 'failed' : combineStatus(flows.map((f) => f.status));
  const durationMs = flows.reduce((t, f) => t + f.durationMs, 0);
  return { name, status, startedAt, durationMs, flows, problems, notRun, ...(typeof seed === 'string' ? { seed } : {}) };
}

/** Stored on a cancelled run. */
export const CANCELLED_RUN_MESSAGE = 'The run was cancelled. Steps after the cancellation were skipped and cleanup steps ran.';

/** Stores an orchestrated run's final status, summary and JUnit report, and notifies listeners. */
export async function finishStoredRun(
  db: Db,
  input: { runId: string; name: string; problems: RunProblem[]; cancelled: boolean },
): Promise<SuiteRunOutput> {
  const suite = await storedSuite(db, input.runId, input.name, input.problems);
  const status = input.cancelled ? 'cancelled' : suite.status;
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('runs')
      .set({
        status,
        started_at: sql<Date>`coalesce(started_at, now())`,
        finished_at: sql<Date>`now()`,
        summary: JSON.stringify(summarise({ ...suite, status: suite.status })),
        junit_xml: toJUnitXml(suite),
        ...(input.cancelled ? { message: CANCELLED_RUN_MESSAGE } : {}),
      })
      .where('id', '=', input.runId)
      .execute();
    await notifyRun(trx, input.runId);
  });
  return { runId: input.runId, status };
}
