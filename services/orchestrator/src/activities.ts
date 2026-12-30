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
  endRememberedMobileSession,
  parseMobileConfig,
  parsePerfConfigForRuns,
  parseSmsConfig,
  parseUssdConfig,
  parseWebConfig,
  runNextStep,
  secretNamesIn,
  stepsInOrder,
  stepTimeBudget,
  type AdapterRegistry,
  type HealMode,
  type RunState,
  type SecretProvider,
  type StepResult,
} from '@chainwright/engine';
import { dataSecretNames, parseDuration, type Flow } from '@chainwright/flow-schema';
import {
  failPoolWait,
  finishStoredRun,
  leaseFlowRunRow,
  notifyRun,
  recordingRow,
  releaseLease,
  releaseRunLeases,
  renewLease,
  saveFingerprints,
  saveHealProposal,
  saveScreenshotReview,
  StoredBaselines,
  StoredFingerprints,
  type TextEmbedder,
  stepRow,
  storeEvidence,
  type ArtifactStore,
} from '@chainwright/runs';
import type { Db, FlowRunStatus, RunFlowPool } from '@chainwright/store';
import { sql } from 'kysely';
import { AdapterPool } from './pool.js';
import { failRun, startScheduledRun } from './scheduled.js';
import { QUEUES, type Activities, type FlowPlan, type FlowRunOutput, type StepInput, type StepReport } from './types.js';

export interface ActivityDeps {
  db: Db;
  /** Where secret values come from, in this worker's process. */
  secrets?: SecretProvider;
  /** Keeps a run's browser between web steps on this worker. */
  pool?: AdapterPool;
  /** This worker's own queue, for routing later web steps back to the browser it holds. */
  workerQueue?: string;
  /** Where screenshots and transcripts are uploaded (ADR 0018). */
  artifacts?: ArtifactStore;
  /** The flows folder (CW_FLOWS_ROOT), read when a schedule fires (ADR 0019). */
  flowsRoot?: string;
  /** Checkouts of linked repositories (CW_REPOS_DIR), the same folder the API syncs into (ADR 0030). */
  reposDir?: string;
  /** The embedding model healing uses for a project, by its slug (build plan 12.3c). Without it, rules alone. */
  embedderFor?: (project: string) => TextEmbedder;
}

/** Used when CW_SECRETS_DIR is not set: no secret values, and a message saying how to add them. */
export const workerWithoutSecrets: SecretProvider = {
  resolve: async () => ({}),
  missingHint: () => 'This worker has no secrets folder. Set CW_SECRETS_DIR to a folder with one file per secret, named after the secret, and restart the worker.',
};

const BROWSER_LOST = 'The browser for this run was lost when its worker stopped, so this web step did not run.';

/** The message for a step no worker took from its queue in time. */
export function unservedMessage(queue: string): string {
  const name = Object.entries(QUEUES).find(([, q]) => q === queue)?.[0];
  return (
    `No worker took this step from the "${queue}" queue, so it did not run. Start a worker that serves it` +
    (name ? ` (CW_WORKER_QUEUES including ${name}, or not set, which serves every queue).` : '.')
  );
}

function invalidState(message: string): ApplicationFailure {
  return ApplicationFailure.create({ type: 'InvalidRunState', message, nonRetryable: true });
}

interface LoadedFlowRun {
  runId: string;
  projectId: string;
  projectSlug: string;
  /** The run option `heal` (ADR 0048), from the run's stored selection. */
  heal: HealMode | undefined;
  flow: Flow;
  state: RunState;
  environment: { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown; web?: unknown; ussd?: unknown; sms?: unknown; mobile?: unknown; perf?: unknown };
  secretNames: string[];
  rowNumber: number | null;
  rowLabel: string | null;
  rowData: Record<string, unknown> | null;
  file: string;
  pool: RunFlowPool | null;
}

async function loadFlowRun(db: Db, runFlowId: string): Promise<LoadedFlowRun> {
  const row = await db
    .selectFrom('run_flows')
    .innerJoin('runs', 'runs.id', 'run_flows.run_id')
    .innerJoin('projects', 'projects.id', 'runs.project_id')
    .select([
      'projects.slug as project_slug',
      'run_flows.run_id',
      'run_flows.flow',
      'run_flows.state',
      'run_flows.file',
      'run_flows.row_number',
      'run_flows.row_label',
      'run_flows.row_data',
      'run_flows.pool',
      'runs.environment_config',
      'runs.secret_names',
      'runs.project_id',
      'runs.selection',
    ])
    .where('run_flows.id', '=', runFlowId)
    .executeTakeFirst();
  if (!row) throw invalidState(`No flow run with id ${runFlowId} exists. It may have been deleted with its project.`);
  return {
    runId: row.run_id,
    projectId: row.project_id,
    projectSlug: row.project_slug,
    heal: (row.selection as { heal?: HealMode }).heal,
    flow: row.flow as unknown as Flow,
    state: row.state as unknown as RunState,
    environment: (row.environment_config ?? {}) as LoadedFlowRun['environment'],
    secretNames: row.secret_names,
    rowNumber: row.row_number,
    rowLabel: row.row_label,
    rowData: row.row_data,
    file: row.file,
    pool: row.pool as RunFlowPool | null,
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
      const { flow, pool } = await loadFlowRun(db, runFlowId);
      return {
        runFlowId,
        flowId: flow.id,
        steps: stepsInOrder(flow).map(({ step }) => ({
          stepId: step.id,
          channel: step.channel,
          budgetMs: stepTimeBudget(step, undefined, { durableRetries: true }),
        })),
        ...(pool ? { pool: { name: pool.name, waitMs: pool.waitMs } } : {}),
      };
    },

    async leaseRow(runFlowId: string) {
      const lease = await leaseFlowRunRow(db, runFlowId);
      return lease ? { leaseId: lease.leaseId } : {};
    },

    async renewLease(leaseId: string) {
      return await renewLease(db, leaseId);
    },

    async releaseLease(leaseId: string) {
      await releaseLease(db, leaseId);
    },

    async failPoolWait(runFlowId: string): Promise<FlowRunOutput> {
      await failPoolWait(db, runFlowId);
      const { flow } = await loadFlowRun(db, runFlowId);
      return { runFlowId, flowId: flow.id, status: 'failed', steps: 0 };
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
          .select(['status', 'step_id', 'attempts'])
          .where('run_flow_id', '=', input.runFlowId)
          .where('flow_step', '=', input.position)
          .executeTakeFirst();
        if (!stored) throw invalidState(`Step ${input.position} of flow run ${input.runFlowId} is marked done but has no stored result.`);
        return {
          position: input.position,
          stepId: stored.step_id,
          status: stored.status,
          blocked: state.blocked,
          attempts: stored.attempts,
          repeated: true,
        };
      }
      if (state.next < input.position) {
        throw invalidState(`Flow run ${input.runFlowId} is at step ${state.next}, not ${input.position}. Steps must run in order.`);
      }
      // This attempt already ran and was stored (the activity is being retried): report the stored wait again.
      const made = state.attempt?.number ?? 0;
      const asked = input.attempt ?? 0;
      // After a cancellation, a setup or main step does not wait again: the engine ends it as cancelled.
      if (state.attempt && made > asked && !(input.cancelled && planned.phase !== 'teardown')) {
        const delay = planned.step.retry?.delay;
        return {
          position: input.position,
          stepId: planned.step.id,
          status: state.attempt.status,
          blocked: state.blocked,
          retryInMs: delay ? parseDuration(delay) : 0,
          attempts: made,
          repeated: true,
        };
      }
      if (made < asked) {
        throw invalidState(`Step ${input.position} of flow run ${input.runFlowId} has made ${made} attempts, not ${asked}.`);
      }

      const web = planned.step.channel === 'web';
      let result: StepResult;
      let newState: RunState;
      let retryInMs: number | undefined;
      const startedAt = state.attempt ? new Date(state.attempt.startedAt) : new Date();

      const notRun = input.browserLost && web ? BROWSER_LOST : input.unservedQueue ? unservedMessage(input.unservedQueue) : undefined;
      if (notRun && !(input.cancelled && planned.phase !== 'teardown')) {
        result = {
          id: planned.step.id,
          phase: planned.phase,
          channel: planned.step.channel,
          status: 'error',
          attempts: 0,
          durationMs: 0,
          message: notRun,
          assertions: [],
          extracted: {},
          evidence: [],
        };
        const label = (planned.step.name ?? planned.step.intent)?.replace(/\s+/g, ' ').trim();
        if (label !== undefined) result.label = label;
        newState = { ...state, next: state.next + 1, blocked: state.blocked || planned.phase !== 'teardown' };
      } else {
        // Plus the secrets the row's cells refer to (`secret:<name>`, ADR 0047).
        const names = [...new Set([...loaded.secretNames, ...secretNamesIn(flow), ...dataSecretNames([{ ...(loaded.environment.data ?? {}), ...(loaded.rowData ?? {}) }])])].sort();
        const secrets = await secretProvider.resolve(names);
        const create = (): AdapterRegistry =>
          createDefaultAdapters({
            databases: parseDatabases(loaded.environment.databases),
            web: parseWebConfig(loaded.environment.web),
            ussd: parseUssdConfig(loaded.environment.ussd),
            sms: parseSmsConfig(loaded.environment.sms),
            mobile: parseMobileConfig(loaded.environment.mobile),
            perf: parsePerfConfigForRuns(loaded.environment.perf),
            secrets,
          });
        const adapters = web ? pool.get(input.runFlowId, create) : create();
        // Often enough that a cancellation (delivered with a heartbeat) stops the step within a few seconds.
        const heartbeatMs = Math.min(1_000, Math.max(500, Math.floor((context.info.heartbeatTimeoutMs ?? 30_000) / 3)));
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
            // Waits between retry attempts are durable timers in the workflow, not sleeps in this worker.
            durableRetries: true,
            // Passing web steps remember their elements, so a later run can heal them (ADR 0048).
            fingerprints: true,
            // A web action whose element is missing names the element it most likely is now (web.heal, ADR 0048).
            // With the gateway's embedding model, names are compared by meaning too (build plan 12.3c).
            healer: new StoredFingerprints(db, loaded.projectId, deps.embedderFor?.(loaded.projectSlug)),
            file: loaded.file,
            // Visual checks compare with the project's approved baselines (build plan 16.1b).
            baselines: new StoredBaselines(db, loaded.projectId, loaded.projectSlug),
            ...(loaded.heal ? { heal: loaded.heal } : {}),
          });
          if (next === null) throw invalidState(`Flow run ${input.runFlowId} has no step left to run.`);
          result = next.result;
          retryInMs = next.retryInMs;
          // Saved values can hold a secret the system under test echoed back; never store it (ADR 0016).
          newState = { ...next.state, stepValues: new Masker(Object.values(secrets)).maskDeep(next.state.stepValues) };
        } finally {
          clearInterval(beat);
          if (!web) await adapters.close();
        }
      }

      const workerQueue = web && deps.workerQueue !== undefined && pool.has(input.runFlowId) ? { workerQueue: deps.workerQueue } : {};
      if (retryInMs !== undefined) {
        // Not finished: store how many attempts were made, so the next call carries on from there.
        await db.transaction().execute(async (trx) => {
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
          retryInMs,
          attempts: result.attempts,
          ...workerQueue,
        };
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

      // Files first, under a key fixed by the step's place, so a repeated activity overwrites them.
      const evidence = await storeEvidence(result.evidence, deps.artifacts, `runs/${loaded.runId}/${input.runFlowId}/step-${input.position + 1}`);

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
          .values(
            stepRow(result, {
              runId: loaded.runId,
              position: count.n,
              flowId: flow.id,
              file: loaded.file,
              rowNumber: loaded.rowNumber,
              rowLabel: loaded.rowLabel,
              startedAt,
              runFlowId: input.runFlowId,
              flowStep: input.position,
            }, evidence),
          )
          .execute();
        if (result.status === 'passed') await saveFingerprints(trx, { runId: loaded.runId, file: loaded.file, stepId: result.id }, result.fingerprints);
        // A heal candidate becomes a proposed fix for review (build plan 12.4).
        await saveHealProposal(trx, { runId: loaded.runId, file: loaded.file, stepId: result.id }, result.heal, evidence);
        // A failed visual check opens a screenshot review (build plan 16.1b).
        await saveScreenshotReview(trx, { runId: loaded.runId, file: loaded.file, flowId: flow.id, stepId: result.id }, result.visual, result.evidence);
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
        await notifyRun(trx, loaded.runId);
      });

      return {
        position: input.position,
        stepId: result.id,
        status: result.status,
        blocked: newState.blocked,
        attempts: result.attempts,
        ...workerQueue,
        ...(repeated ? { repeated } : {}),
      };
    },

    async endRun(runFlowId: string): Promise<void> {
      if (!pool.has(runFlowId)) return;
      const loaded = await loadFlowRun(db, runFlowId);
      const steps = await db.selectFrom('run_steps').select('status').where('run_flow_id', '=', runFlowId).execute();
      const passed = flowStatus(steps.map((s) => s.status), false) === 'passed';
      const recorded = await pool.end(runFlowId, { passed });
      if (recorded.length === 0) return;
      // Browser videos and traces (ADR 0038), under keys fixed by the flow run, so a repeated activity overwrites them.
      const evidence = await storeEvidence(recorded, deps.artifacts, `runs/${loaded.runId}/${runFlowId}/recordings`);
      await db
        .insertInto('run_recordings')
        .values(
          recordingRow(
            { runId: loaded.runId, flowId: loaded.flow.id, file: loaded.file, rowNumber: loaded.rowNumber, rowLabel: loaded.rowLabel, runFlowId },
            evidence,
          ),
        )
        .onConflict((c) => c.column('run_flow_id').doUpdateSet({ evidence: JSON.stringify(evidence) }))
        .execute();
    },

    async finishRun(input) {
      const output = await finishStoredRun(db, input);
      // Leases a flow run could not release itself (it failed, or a lease came back after a cancellation).
      await releaseRunLeases(db, [input.runId]);
      return output;
    },

    async startScheduledRun(input) {
      return await startScheduledRun(db, deps.flowsRoot, input, deps.reposDir, secretProvider);
    },

    async failRun(input) {
      await failRun(db, input);
    },

    async finishFlow(input: { runFlowId: string; cancelled: boolean }): Promise<FlowRunOutput> {
      const loaded = await loadFlowRun(db, input.runFlowId);
      const { flow } = loaded;
      // Mobile steps of an orchestrated run share one Appium session, kept in the run's memory (ADR 0061): end it.
      const session = loaded.state.memory?.['mobile'];
      if (session) {
        try {
          const mobile = parseMobileConfig(loaded.environment.mobile);
          const secrets = mobile?.passwordSecret ? await secretProvider.resolve([mobile.passwordSecret]) : {};
          await endRememberedMobileSession(mobile, secrets, session);
        } catch {
          // Appium closes sessions left idle for newCommandTimeout itself.
        }
      }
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
