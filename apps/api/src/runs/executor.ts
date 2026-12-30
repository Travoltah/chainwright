/**
 * Runs flows for the API (ADR 0016, decision 8). The in-process executor runs the engine inside the API
 * process; M2 adds a Temporal executor behind the same interface.
 */
import { GatewayClient } from '@chainwright/llm';
import { Inject, Injectable, Logger, Optional, type BeforeApplicationShutdown } from '@nestjs/common';
import {
  createDefaultAdapters,
  Masker,
  parseDatabases,
  parseMobileConfig,
  parsePerfConfigForRuns,
  parseSmsConfig,
  parseUssdConfig,
  parseWebConfig,
  runSuite,
  secretNamesIn,
  toJUnitXml,
  type HealMode,
  type SecretProvider,
  type SuiteEntry,
  type SuiteFlowResult,
  type SuiteProblem,
  type SuiteRunResult,
} from '@chainwright/engine';
import {
  CANCELLED_RUN_MESSAGE,
  PostgresPoolLeaser,
  recordingRow,
  saveFingerprints,
  saveHealProposal,
  saveScreenshotReview,
  StoredBaselines,
  StoredFingerprints,
  releaseRunLeases,
  resolveQueryRows,
  stepRow,
  storeEvidence,
  summarise,
  type ArtifactStore,
} from '@chainwright/runs';
import { dataSecretNames } from '@chainwright/flow-schema';
import { sql } from 'kysely';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { finishedEvent, queuedEvent, RunEventHub, startedEvent, stepEndEvent, stepStartEvent, type StepPlace } from './events.js';

/** Everything needed to run one stored run. */
export interface RunJob {
  runId: string;
  /** The project the run belongs to; pool leases are per project. */
  projectId: string;
  queuedAt: Date;
  name: string;
  entries: SuiteEntry[];
  problems: SuiteProblem[];
  failFast: boolean;
  /** How many flows may run at the same time (ADR 0036). */
  parallelFlows: number;
  /** The seed of generated values (ADR 0047). */
  seed: string;
  /** The run option `heal` (ADR 0048), when the request set it. */
  heal?: HealMode;
  /** The environment's stored sections; empty when the run has no environment. */
  environment: { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown; web?: unknown; ussd?: unknown; sms?: unknown; mobile?: unknown; perf?: unknown };
  secretNames: string[];
}

export interface RunExecutor {
  /** Starts the run. The promise settles when the run has finished and its results are stored; it never rejects. */
  start(job: RunJob): Promise<void>;
  /**
   * Asks the run to stop: the running step stops, the remaining steps are skipped, and cleanup still runs; the
   * run then ends `cancelled`. Resolves false when this executor cannot reach the run.
   */
  cancel(runId: string): Promise<boolean>;
  /** True when runs execute in this process (live events come from the in-process hub). */
  readonly inProcess: boolean;
}


export const RUN_EXECUTOR = Symbol('RUN_EXECUTOR');
export const SECRET_PROVIDER = Symbol('SECRET_PROVIDER');
/** Where evidence files are kept (ADR 0018), or null when CW_ARTIFACTS_ENDPOINT is not set. */
export const ARTIFACT_STORE = Symbol('ARTIFACT_STORE');

/** Used when CW_SECRETS_DIR is not set: no secret values, and a message saying how to add them. */
export const noSecretProvider: SecretProvider = {
  resolve: async () => ({}),
  missingHint: () =>
    'This API has no secrets folder. Set CW_SECRETS_DIR to a folder with one file per secret, named after the secret, and restart the API.',
};

export { summarise } from '@chainwright/runs';

@Injectable()
export class InProcessRunExecutor implements RunExecutor, BeforeApplicationShutdown {
  readonly inProcess = true;
  private readonly logger = new Logger('Runs');
  private readonly active = new Set<Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
    private readonly hub: RunEventHub,
    @Inject(ARTIFACT_STORE) private readonly artifacts: ArtifactStore | null,
    @Optional() @Inject(API_CONFIG) private readonly config?: ApiConfig,
  ) {}

  start(job: RunJob): Promise<void> {
    this.controllers.set(job.runId, new AbortController());
    this.hub.open(job.runId);
    this.hub.publish(job.runId, queuedEvent(job.runId, job.queuedAt));
    const done = this.execute(job).finally(() => {
      this.active.delete(done);
      this.controllers.delete(job.runId);
    });
    this.active.add(done);
    return done;
  }

  async cancel(runId: string): Promise<boolean> {
    const controller = this.controllers.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /**
   * The healer of a project's runs. With CW_GATEWAY_URL set, names are also compared by meaning through the
   * gateway's embedding model, when it has one (build plan 12.3c); the gateway's budgets and audit log see the
   * project by its slug. An embedding call gives up after 8 seconds, within healing's own budget.
   */
  private async healerFor(projectId: string): Promise<StoredFingerprints> {
    const url = this.config?.gatewayUrl;
    if (!url) return new StoredFingerprints(this.db, projectId);
    const project = await this.db.selectFrom('projects').select('slug').where('id', '=', projectId).executeTakeFirst();
    const token = process.env['CW_GATEWAY_TOKEN'];
    return new StoredFingerprints(
      this.db,
      projectId,
      new GatewayClient({ url, ...(token ? { token } : {}), ...(project ? { project: project.slug } : {}), timeoutMs: 8_000 }),
    );
  }

  /** The project's approved baseline screenshots, for visual checks (build plan 16.1b). */
  private async baselinesFor(projectId: string): Promise<StoredBaselines> {
    const project = await this.db.selectFrom('projects').select('slug').where('id', '=', projectId).executeTakeFirstOrThrow();
    return new StoredBaselines(this.db, projectId, project.slug);
  }

  /** Lets running flows finish and store their results before the database pool closes. */
  async beforeApplicationShutdown(): Promise<void> {
    if (this.active.size > 0) this.logger.log(`Waiting for ${this.active.size} run(s) to finish before stopping`);
    await Promise.allSettled([...this.active]);
  }

  private async execute(prepared: RunJob): Promise<void> {
    let job = prepared;
    let masker = new Masker([]);
    try {
      const started = await this.db
        .updateTable('runs')
        .set({ status: 'running', started_at: sql<Date>`now()` })
        .where('id', '=', job.runId)
        .returning('started_at')
        .executeTakeFirstOrThrow();
      if (started.started_at) this.hub.publish(job.runId, startedEvent(job.runId, started.started_at));
      // Datasets from database queries are read now, with the run's environment (ADR 0035).
      job = { ...job, ...(await resolveQueryRows(job, job.environment, job.secretNames, this.secrets, this.controllers.get(job.runId)?.signal)) };
      // The environment's secret names plus every secret the selected flows use; nothing else is read.
      // Data cells that refer to a secret (`secret:<name>`, ADR 0047) add theirs.
      const names = new Set([
        ...job.secretNames,
        ...job.entries.flatMap((entry) => secretNamesIn(entry.flow)),
        ...job.entries.flatMap((entry) => dataSecretNames(entry.rows ?? [])),
        ...dataSecretNames([job.environment.data ?? {}]),
      ]);
      const secrets = await this.secrets.resolve([...names].sort());
      masker = new Masker(Object.values(secrets));
      const { suite, steps } = await this.runAndRecord(job, secrets);
      const cancelled = this.controllers.get(job.runId)?.signal.aborted === true;
      const finished = await this.db
        .updateTable('runs')
        .set({
          status: cancelled ? 'cancelled' : suite.status,
          finished_at: sql<Date>`now()`,
          summary: JSON.stringify(masker.maskDeep(summarise(suite))),
          junit_xml: masker.mask(toJUnitXml(suite)),
          ...(cancelled ? { message: CANCELLED_RUN_MESSAGE } : {}),
        })
        .where('id', '=', job.runId)
        .returningAll()
        .executeTakeFirstOrThrow();
      this.hub.publish(job.runId, finishedEvent(finished, steps));
    } catch (e) {
      const reason = masker.mask(e instanceof Error ? e.message : String(e));
      this.logger.error(`Run ${job.runId} stopped: ${reason}`);
      await this.db
        .updateTable('runs')
        .set({
          status: 'error',
          finished_at: sql<Date>`now()`,
          message: `The run stopped because of a problem in Chainwright, not in the system under test: ${reason}`,
        })
        .where('id', '=', job.runId)
        .returningAll()
        .executeTakeFirstOrThrow()
        .then(
          async (run) => {
            const stored = await this.db.selectFrom('run_steps').select(this.db.fn.countAll<number>().as('n')).where('run_id', '=', job.runId).executeTakeFirst();
            this.hub.publish(job.runId, finishedEvent(run, Number(stored?.n ?? 0)));
          },
          (err: unknown) => this.logger.error(`Could not record the end of run ${job.runId}: ${String(err)}`),
        );
    } finally {
      this.hub.close(job.runId);
    }
  }

  /**
   * Runs the suite, writing each step as it finishes, in order. Positions follow the order steps finish, so event
   * ids only grow. While rows of a flow with parallelRows (ADR 0034) or several flows (ADR 0036) run at the same
   * time, which step finishes next is not known when one starts, so its step:start is sent together with its
   * step:end, as for Temporal runs.
   */
  private async runAndRecord(job: RunJob, secrets: Record<string, string>): Promise<{ suite: SuiteRunResult; steps: number }> {
    const signal = this.controllers.get(job.runId)?.signal;
    let position = 0;
    const flowsAtOnce = Math.max(1, Math.min(job.parallelFlows, job.entries.length));
    /** Per running flow (by suite position): whether its steps can finish out of order. */
    const running = new Map<number, { parallel: boolean }>();
    /** When each row's current step started. Key: flow position and row number (0 without rows). */
    const started = new Map<string, Date>();
    let writes: Promise<void> = Promise.resolve();
    let writeError: unknown;
    const queue = (work: () => Promise<unknown>): void => {
      writes = writes.then(work).then(
        () => undefined,
        (e: unknown) => {
          writeError ??= e;
        },
      );
    };

    const adapters = createDefaultAdapters({
      databases: parseDatabases(job.environment.databases),
      web: parseWebConfig(job.environment.web),
      ussd: parseUssdConfig(job.environment.ussd),
      sms: parseSmsConfig(job.environment.sms),
      mobile: parseMobileConfig(job.environment.mobile),
      perf: parsePerfConfigForRuns(job.environment.perf),
      secrets,
    });
    let suite: SuiteRunResult;
    try {
      suite = await runSuite(job.entries, {
        name: job.name,
        env: job.environment.env ?? {},
        data: job.environment.data ?? {},
        secrets,
        missingSecretHint: (name) => this.secrets.missingHint(name),
        adapters,
        ...(signal ? { signal } : {}),
        failFast: job.failFast,
        parallelFlows: flowsAtOnce,
        seed: job.seed,
        ...(job.heal ? { heal: job.heal } : {}),
        problems: job.problems,
        // Passing web steps remember their elements, so a later run can heal them (ADR 0048).
        fingerprints: true,
        // A web action whose element is missing names the element it most likely is now (web.heal, ADR 0048).
        healer: await this.healerFor(job.projectId),
        // Visual checks compare with the project's approved baselines (build plan 16.1b).
        baselines: await this.baselinesFor(job.projectId),
        // Pool rows are leased in Postgres, so other runs, API instances and workers never get the same row.
        leaser: new PostgresPoolLeaser(this.db, { projectId: job.projectId, runId: job.runId }),
        onFlow: (e) => {
          if (e.type === 'flow:start') {
            const runs = e.entry.pool ? e.entry.pool.take : (e.entry.rows?.length ?? 1);
            running.set(e.index, { parallel: flowsAtOnce > 1 || Math.min(e.entry.rowConcurrency ?? 1, runs) > 1 });
          } else {
            running.delete(e.index);
            this.queueRecordings(job.runId, e.index, e.result, queue);
          }
        },
        onEvent: (e, ref, flow) => {
          const row = ref ? { number: ref.row, label: ref.label } : null;
          const key = `${flow.index}:${ref?.row ?? 0}`;
          const parallel = running.get(flow.index)?.parallel ?? true;
          if (e.type === 'step:start') {
            started.set(key, new Date());
            if (!parallel) this.hub.publish(job.runId, stepStartEvent(placeOf(position, flow, row, e.phase, e.step.id, labelOf(e.step), e.step.channel)));
            return;
          }
          if (e.type !== 'step:end') return;
          const r = e.result;
          const at = { position: position++, startedAt: started.get(key) ?? new Date() };
          started.delete(key);
          const where = placeOf(at.position, flow, row, r.phase, r.id, r.label ?? null, r.channel);
          if (parallel) this.hub.publish(job.runId, stepStartEvent(where));
          this.hub.publish(
            job.runId,
            stepEndEvent({
              ...where,
              status: r.status,
              attempts: r.attempts,
              durationMs: Math.round(r.durationMs),
              message: r.message ?? null,
              assertions: r.assertions,
              extracted: r.extracted,
            }),
          );
          const place = {
            runId: job.runId,
            position: at.position,
            flowId: flow.flowId,
            file: flow.file,
            rowNumber: row?.number ?? null,
            rowLabel: row?.label ?? null,
            startedAt: at.startedAt,
          };
          queue(async () => {
            const evidence = await storeEvidence(r.evidence, this.artifacts ?? undefined, `runs/${job.runId}/step-${place.position + 1}`);
            await this.db.insertInto('run_steps').values(stepRow(r, place, evidence)).execute();
            if (r.status === 'passed') await saveFingerprints(this.db, { runId: job.runId, file: flow.file, stepId: r.id }, r.fingerprints);
            // A heal candidate becomes a proposed fix for review (build plan 12.4).
            await saveHealProposal(this.db, { runId: job.runId, file: flow.file, stepId: r.id }, r.heal, evidence);
            // A failed visual check opens a screenshot review (build plan 16.1b).
            await saveScreenshotReview(this.db, { runId: job.runId, file: flow.file, flowId: flow.flowId, stepId: r.id }, r.visual, r.evidence);
          });
        },
      });
    } finally {
      await adapters.close();
    }
    await writes;
    if (writeError !== undefined) throw writeError;
    return { suite, steps: position };
  }
  /** Stores the browser videos and traces of a finished flow (each of its data rows), when it recorded any (ADR 0038). */
  private queueRecordings(runId: string, index: number, flow: SuiteFlowResult, queue: (work: () => Promise<unknown>) => void): void {
    const runs = 'rows' in flow.result ? flow.result.rows.map((r) => ({ row: r.row, label: r.label, result: r.result })) : [{ row: null, label: null, result: flow.result }];
    for (const { row, label, result } of runs) {
      const recorded = result.evidence ?? [];
      if (recorded.length === 0) continue;
      queue(async () => {
        const prefix = `runs/${runId}/recordings/flow-${index + 1}${row === null ? '' : `-row-${row}`}`;
        const evidence = await storeEvidence(recorded, this.artifacts ?? undefined, prefix);
        await this.db
          .insertInto('run_recordings')
          .values(recordingRow({ runId, flowId: flow.flowId, file: flow.file, rowNumber: row, rowLabel: label }, evidence))
          .execute();
      });
    }
  }
}

function placeOf(
  position: number,
  flow: { file: string; flowId: string },
  row: { number: number; label: string } | null,
  phase: string,
  stepId: string,
  label: string | null,
  channel: string,
): StepPlace {
  return { position, file: flow.file, flowId: flow.flowId, row: row?.number ?? null, rowLabel: row?.label ?? null, phase, stepId, label, channel };
}

/** The engine's step label: the step's name, else its intent (see StepResult.label). */
function labelOf(step: { name?: string; intent?: string }): string | null {
  return (step.name ?? step.intent)?.replace(/\s+/g, ' ').trim() ?? null;
}

/**
 * Marks runs that were queued or running when the API stopped, and frees the pool rows they held. Called once at
 * startup, before serving.
 */
export async function markInterruptedRuns(db: Db): Promise<number> {
  const rows = await db
    .updateTable('runs')
    .set({
      status: 'error',
      finished_at: sql<Date>`now()`,
      message: 'The API restarted while this run was in progress, so it did not finish. Start it again.',
    })
    .where('status', 'in', ['queued', 'running'])
    .returning('id')
    .execute();
  await releaseRunLeases(db, rows.map((r) => r.id));
  return rows.length;
}
