/**
 * Runs flows for the API (ADR 0016, decision 8). The in-process executor runs the engine inside the API
 * process; M2 adds a Temporal executor behind the same interface.
 */
import { Inject, Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import {
  createDefaultAdapters,
  Masker,
  parseDatabases,
  parseWebConfig,
  runSuite,
  secretNamesIn,
  toJUnitXml,
  type Evidence,
  type SecretProvider,
  type StepResult,
  type SuiteEntry,
  type SuiteProblem,
  type SuiteRunResult,
} from '@chainwright/engine';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { DATABASE } from '../injection.js';
import { finishedEvent, queuedEvent, RunEventHub, startedEvent, stepEndEvent, stepStartEvent, type StepPlace } from './events.js';

/** Everything needed to run one stored run. */
export interface RunJob {
  runId: string;
  queuedAt: Date;
  name: string;
  entries: SuiteEntry[];
  problems: SuiteProblem[];
  failFast: boolean;
  /** The environment's stored sections; empty when the run has no environment. */
  environment: { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown; web?: unknown };
  secretNames: string[];
}

export interface RunExecutor {
  /** Starts the run. The promise settles when the run has finished and its results are stored; it never rejects. */
  start(job: RunJob): Promise<void>;
}


export const RUN_EXECUTOR = Symbol('RUN_EXECUTOR');
export const SECRET_PROVIDER = Symbol('SECRET_PROVIDER');

/** Used when CW_SECRETS_DIR is not set: no secret values, and a message saying how to add them. */
export const noSecretProvider: SecretProvider = {
  resolve: async () => ({}),
  missingHint: () =>
    'This API has no secrets folder. Set CW_SECRETS_DIR to a folder with one file per secret, named after the secret, and restart the API.',
};

/** Evidence as stored: screenshots are left out until artifact storage exists. */
function storedEvidence(evidence: Evidence[]): Record<string, unknown>[] {
  return evidence.map((e) =>
    e.kind === 'screenshot'
      ? { kind: e.kind, label: e.label, contentType: e.contentType ?? 'image/png', content: '', omitted: 'Screenshots are not stored yet.' }
      : { ...e },
  );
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
    steps: { total: steps.length, passed: count('passed'), failed: count('failed'), error: count('error'), skipped: count('skipped'), notCompiled: count('not_compiled') },
    flows: suite.flows.map((f) => ({
      file: f.file,
      flowId: f.flowId,
      flowName: f.flowName,
      status: f.status,
      durationMs: f.durationMs,
      ...('rows' in f.result ? { rows: f.result.rows.map((r) => ({ row: r.row, label: r.label, status: r.result.status })) } : {}),
    })),
    problems: suite.problems,
    notRun: suite.notRun,
  };
}

@Injectable()
export class InProcessRunExecutor implements RunExecutor, BeforeApplicationShutdown {
  private readonly logger = new Logger('Runs');
  private readonly active = new Set<Promise<void>>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
    private readonly hub: RunEventHub,
  ) {}

  start(job: RunJob): Promise<void> {
    this.hub.open(job.runId);
    this.hub.publish(job.runId, queuedEvent(job.runId, job.queuedAt));
    const done = this.execute(job).finally(() => this.active.delete(done));
    this.active.add(done);
    return done;
  }

  /** Lets running flows finish and store their results before the database pool closes. */
  async beforeApplicationShutdown(): Promise<void> {
    if (this.active.size > 0) this.logger.log(`Waiting for ${this.active.size} run(s) to finish before stopping`);
    await Promise.allSettled([...this.active]);
  }

  private async execute(job: RunJob): Promise<void> {
    let masker = new Masker([]);
    try {
      const started = await this.db
        .updateTable('runs')
        .set({ status: 'running', started_at: sql<Date>`now()` })
        .where('id', '=', job.runId)
        .returning('started_at')
        .executeTakeFirstOrThrow();
      if (started.started_at) this.hub.publish(job.runId, startedEvent(job.runId, started.started_at));
      // The environment's secret names plus every secret the selected flows use; nothing else is read.
      const names = new Set([...job.secretNames, ...job.entries.flatMap((entry) => secretNamesIn(entry.flow))]);
      const secrets = await this.secrets.resolve([...names].sort());
      masker = new Masker(Object.values(secrets));
      const { suite, steps } = await this.runAndRecord(job, secrets);
      const finished = await this.db
        .updateTable('runs')
        .set({
          status: suite.status,
          finished_at: sql<Date>`now()`,
          summary: JSON.stringify(masker.maskDeep(summarise(suite))),
          junit_xml: masker.mask(toJUnitXml(suite)),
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

  /** Runs the suite, writing each step as it finishes, in order. */
  private async runAndRecord(job: RunJob, secrets: Record<string, string>): Promise<{ suite: SuiteRunResult; steps: number }> {
    let position = 0;
    let flow = { file: '', flowId: '' };
    let row: { number: number; label: string } | null = null;
    let stepStarted = new Date();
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
        failFast: job.failFast,
        problems: job.problems,
        onFlow: (e) => {
          if (e.type === 'flow:start') {
            flow = { file: e.entry.file, flowId: e.entry.flow.id };
            row = null;
          }
        },
        onRow: (e) => {
          row = e.type === 'row:start' ? { number: e.row, label: e.label } : null;
        },
        onEvent: (e) => {
          if (e.type === 'step:start') {
            stepStarted = new Date();
            this.hub.publish(job.runId, stepStartEvent(placeOf(position, flow, row, e.phase, e.step.id, labelOf(e.step), e.step.channel)));
            return;
          }
          if (e.type !== 'step:end') return;
          const r = e.result;
          this.hub.publish(
            job.runId,
            stepEndEvent({
              ...placeOf(position, flow, row, r.phase, r.id, r.label ?? null, r.channel),
              status: r.status,
              attempts: r.attempts,
              durationMs: Math.round(r.durationMs),
              message: r.message ?? null,
              assertions: r.assertions,
              extracted: r.extracted,
            }),
          );
          const values = {
            run_id: job.runId,
            position: position++,
            flow_id: flow.flowId,
            flow_file: flow.file,
            row_number: row?.number ?? null,
            row_label: row?.label ?? null,
            phase: r.phase,
            step_id: r.id,
            label: r.label ?? null,
            channel: r.channel,
            status: r.status,
            attempts: r.attempts,
            started_at: stepStarted,
            duration_ms: Math.round(r.durationMs),
            message: r.message ?? null,
            outputs: JSON.stringify({ assertions: r.assertions, extracted: r.extracted }),
            evidence: JSON.stringify(storedEvidence(r.evidence)),
          };
          queue(() => this.db.insertInto('run_steps').values(values).execute());
        },
      });
    } finally {
      await adapters.close();
    }
    await writes;
    if (writeError !== undefined) throw writeError;
    return { suite, steps: position };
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

/** Marks runs that were queued or running when the API stopped. Called once at startup, before serving. */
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
  return rows.length;
}
