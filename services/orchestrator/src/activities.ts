/**
 * Activities: the only place the orchestrator runs flows (ADR 0010, ADR 0017). Each runStep call loads the flow
 * snapshot and RunState from Postgres, runs one step with the engine, and stores the masked result and the new
 * state in one transaction. Calling it again for a step that already ran returns the stored outcome.
 */
import { ApplicationFailure, Context } from '@temporalio/activity';
import {
  createDefaultAdapters,
  Masker,
  parseDatabases,
  parseWebConfig,
  runNextStep,
  secretNamesIn,
  stepsInOrder,
  stepTimeBudget,
  type AdapterRegistry,
  type Evidence,
  type RunState,
  type SecretProvider,
  type StepResult,
} from '@chainwright/engine';
import type { Flow } from '@chainwright/flow-schema';
import type { Db, FlowRunStatus } from '@chainwright/store';
import { sql } from 'kysely';
import { AdapterPool } from './pool.js';
import type { Activities, FlowPlan, FlowRunOutput, StepInput, StepReport } from './types.js';

export interface ActivityDeps {
  db: Db;
  /** Where secret values come from, in this worker's process. */
  secrets?: SecretProvider;
  /** Keeps a run's browser between web steps on this worker. */
  pool?: AdapterPool;
  /** This worker's own queue, for routing later web steps back to the browser it holds. */
  workerQueue?: string;
}

/** Used when CW_SECRETS_DIR is not set: no secret values, and a message saying how to add them. */
export const workerWithoutSecrets: SecretProvider = {
  resolve: async () => ({}),
  missingHint: () => 'This worker has no secrets folder. Set CW_SECRETS_DIR to a folder with one file per secret, named after the secret, and restart the worker.',
};

const BROWSER_LOST = 'The browser for this run was lost when its worker stopped, so this web step did not run.';

function invalidState(message: string): ApplicationFailure {
  return ApplicationFailure.create({ type: 'InvalidRunState', message, nonRetryable: true });
}

/** Evidence as stored: screenshots are left out until artifact storage exists (slice 2.7). */
function storedEvidence(evidence: Evidence[]): Record<string, unknown>[] {
  return evidence.map((e) =>
    e.kind === 'screenshot'
      ? { kind: e.kind, label: e.label, contentType: e.contentType ?? 'image/png', content: '', omitted: 'Screenshots are not stored yet.' }
      : { ...e },
  );
}

interface LoadedFlowRun {
  runId: string;
  flow: Flow;
  state: RunState;
  environment: { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown; web?: unknown };
  secretNames: string[];
  rowNumber: number | null;
  rowLabel: string | null;
  rowData: Record<string, unknown> | null;
  file: string;
}

async function loadFlowRun(db: Db, runFlowId: string): Promise<LoadedFlowRun> {
  const row = await db
    .selectFrom('run_flows')
    .innerJoin('runs', 'runs.id', 'run_flows.run_id')
    .select([
      'run_flows.run_id',
      'run_flows.flow',
      'run_flows.state',
      'run_flows.file',
      'run_flows.row_number',
      'run_flows.row_label',
      'run_flows.row_data',
      'runs.environment_config',
      'runs.secret_names',
    ])
    .where('run_flows.id', '=', runFlowId)
    .executeTakeFirst();
  if (!row) throw invalidState(`No flow run with id ${runFlowId} exists. It may have been deleted with its project.`);
  return {
    runId: row.run_id,
    flow: row.flow as unknown as Flow,
    state: row.state as unknown as RunState,
    environment: (row.environment_config ?? {}) as LoadedFlowRun['environment'],
    secretNames: row.secret_names,
    rowNumber: row.row_number,
    rowLabel: row.row_label,
    rowData: row.row_data,
    file: row.file,
  };
}

function flowStatus(statuses: string[], cancelled: boolean): FlowRunStatus {
  if (cancelled) return 'cancelled';
  if (statuses.some((s) => s === 'failed' || s === 'error')) return 'failed';
  if (statuses.includes('not_compiled')) return 'incomplete';
  return 'passed';
}

export function createActivities(deps: ActivityDeps): Activities {
  const { db } = deps;
  const secretProvider = deps.secrets ?? workerWithoutSecrets;
  const pool = deps.pool ?? new AdapterPool();

  return {
    async planFlow(runFlowId: string): Promise<FlowPlan> {
      const { flow } = await loadFlowRun(db, runFlowId);
      return {
        runFlowId,
        flowId: flow.id,
        steps: stepsInOrder(flow).map(({ step }) => ({ stepId: step.id, channel: step.channel, budgetMs: stepTimeBudget(step) })),
      };
    },

    async runStep(input: StepInput): Promise<StepReport> {
      const context = Context.current();
      const loaded = await loadFlowRun(db, input.runFlowId);
      const { flow, state } = loaded;
      const planned = stepsInOrder(flow)[input.position];
      if (!planned) throw invalidState(`Flow ${flow.id} has no step at position ${input.position}.`);

      // Already done (the activity is being retried after it stored its result): report what was stored.
      if (state.next > input.position) {
        const stored = await db
          .selectFrom('run_steps')
          .select(['status', 'step_id'])
          .where('run_flow_id', '=', input.runFlowId)
          .where('flow_step', '=', input.position)
          .executeTakeFirst();
        if (!stored) throw invalidState(`Step ${input.position} of flow run ${input.runFlowId} is marked done but has no stored result.`);
        return { position: input.position, stepId: stored.step_id, status: stored.status, blocked: state.blocked, repeated: true };
      }
      if (state.next < input.position) {
        throw invalidState(`Flow run ${input.runFlowId} is at step ${state.next}, not ${input.position}. Steps must run in order.`);
      }

      const web = planned.step.channel === 'web';
      let result: StepResult;
      let newState: RunState;
      const startedAt = new Date();

      if (input.browserLost && web && !(input.cancelled && planned.phase !== 'teardown')) {
        result = {
          id: planned.step.id,
          phase: planned.phase,
          channel: planned.step.channel,
          status: 'error',
          attempts: 0,
          durationMs: 0,
          message: BROWSER_LOST,
          assertions: [],
          extracted: {},
          evidence: [],
        };
        const label = (planned.step.name ?? planned.step.intent)?.replace(/\s+/g, ' ').trim();
        if (label !== undefined) result.label = label;
        newState = { ...state, next: state.next + 1, blocked: state.blocked || planned.phase !== 'teardown' };
      } else {
        const names = [...new Set([...loaded.secretNames, ...secretNamesIn(flow)])].sort();
        const secrets = await secretProvider.resolve(names);
        const create = (): AdapterRegistry =>
          createDefaultAdapters({ databases: parseDatabases(loaded.environment.databases), web: parseWebConfig(loaded.environment.web), secrets });
        const adapters = web ? pool.get(input.runFlowId, create) : create();
        const heartbeatMs = Math.max(500, Math.floor((context.info.heartbeatTimeoutMs ?? 30_000) / 3));
        const beat = setInterval(() => context.heartbeat(), heartbeatMs);
        try {
          const next = await runNextStep(flow, state, {
            env: loaded.environment.env ?? {},
            data: { ...(loaded.environment.data ?? {}), ...(loaded.rowData ?? {}) },
            secrets,
            adapters,
            missingSecretHint: (name) => secretProvider.missingHint(name),
            signal: context.cancellationSignal,
            cancelled: input.cancelled ?? false,
          });
          if (next === null) throw invalidState(`Flow run ${input.runFlowId} has no step left to run.`);
          result = next.result;
          // Saved values can hold a secret the system under test echoed back; never store it (ADR 0016).
          newState = { ...next.state, stepValues: new Masker(Object.values(secrets)).maskDeep(next.state.stepValues) };
        } finally {
          clearInterval(beat);
          if (!web) await adapters.close();
        }
      }

      const repeated = context.info.attempt > 1;
      if (repeated) {
        result = {
          ...result,
          evidence: [
            ...result.evidence,
            {
              kind: 'log',
              label: 'Orchestrator',
              content: `This step ran again (attempt ${context.info.attempt}) because the worker running it before stopped or lost contact. The system under test may have received it more than once.`,
            },
          ],
        };
      }

      await db.transaction().execute(async (trx) => {
        // One writer at a time per run, so step positions across the run stay in order.
        await sql`select id from runs where id = ${loaded.runId} for update`.execute(trx);
        const count = await trx
          .selectFrom('run_steps')
          .select(sql<number>`count(*)::int`.as('n'))
          .where('run_id', '=', loaded.runId)
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('run_steps')
          .values({
            run_id: loaded.runId,
            run_flow_id: input.runFlowId,
            flow_step: input.position,
            position: count.n,
            flow_id: flow.id,
            flow_file: loaded.file,
            row_number: loaded.rowNumber,
            row_label: loaded.rowLabel,
            phase: result.phase,
            step_id: result.id,
            label: result.label ?? null,
            channel: result.channel,
            status: result.status,
            attempts: result.attempts,
            started_at: startedAt,
            duration_ms: Math.round(result.durationMs),
            message: result.message ?? null,
            outputs: JSON.stringify({ assertions: result.assertions, extracted: result.extracted }),
            evidence: JSON.stringify(storedEvidence(result.evidence)),
          })
          .execute();
        await trx
          .updateTable('run_flows')
          .set({ state: JSON.stringify(newState), updated_at: sql<Date>`now()` })
          .where('id', '=', input.runFlowId)
          .execute();
        await trx
          .updateTable('runs')
          .set({ status: 'running', started_at: sql<Date>`coalesce(started_at, now())` })
          .where('id', '=', loaded.runId)
          .where('status', '=', 'queued')
          .execute();
      });

      return {
        position: input.position,
        stepId: result.id,
        status: result.status,
        blocked: newState.blocked,
        ...(web && deps.workerQueue !== undefined && pool.has(input.runFlowId) ? { workerQueue: deps.workerQueue } : {}),
        ...(repeated ? { repeated } : {}),
      };
    },

    async endRun(runFlowId: string): Promise<void> {
      await pool.end(runFlowId);
    },

    async finishFlow(input: { runFlowId: string; cancelled: boolean }): Promise<FlowRunOutput> {
      const { flow } = await loadFlowRun(db, input.runFlowId);
      const steps = await db.selectFrom('run_steps').select('status').where('run_flow_id', '=', input.runFlowId).execute();
      const status = flowStatus(
        steps.map((s) => s.status),
        input.cancelled,
      );
      await db
        .updateTable('run_flows')
        .set({ status, finished_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
        .where('id', '=', input.runFlowId)
        .execute();
      return { runFlowId: input.runFlowId, flowId: flow.id, status, steps: steps.length };
    },
  };
}
