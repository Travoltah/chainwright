/**
 * Copying finished runs to ClickHouse for trends and flakiness (build plan 21.1, ADR 0064). Postgres stays the record:
 * RunCopier looks for finished runs not yet copied, whichever executor ran them, writes their rows to four tables and
 * marks them. ClickHouse being down only delays the copy: the sweep waits longer each time and tries again. The tables
 * are ReplacingMergeTree, so a run written twice replaces its rows.
 */
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { PERF_RESULTS_TYPE, type LoadTestResults } from '@chainwright/engine';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ClickHouse, ClickHouseError } from './clickhouse.js';

/** The tables, created when the API first copies a run. Later changes are new statements here, recorded in ADR 0064. */
export const TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS runs (
    run_id UUID,
    project_id UUID,
    project LowCardinality(String),
    environment LowCardinality(String),
    trigger LowCardinality(String),
    commit String,
    status LowCardinality(String),
    queued_at DateTime64(3, 'UTC'),
    started_at Nullable(DateTime64(3, 'UTC')),
    finished_at DateTime64(3, 'UTC'),
    duration_ms UInt64,
    tests UInt32,
    steps UInt32,
    failed_steps UInt32,
    copied_at DateTime64(3, 'UTC')
  ) ENGINE = ReplacingMergeTree(copied_at) PARTITION BY toYYYYMM(finished_at) ORDER BY (project_id, finished_at, run_id)`,
  `CREATE TABLE IF NOT EXISTS tests (
    run_id UUID,
    project_id UUID,
    project LowCardinality(String),
    environment LowCardinality(String),
    commit String,
    finished_at DateTime64(3, 'UTC'),
    test String,
    flow_id String,
    row_number UInt32,
    row_label String,
    status LowCardinality(String),
    steps UInt32,
    duration_ms UInt64,
    copied_at DateTime64(3, 'UTC')
  ) ENGINE = ReplacingMergeTree(copied_at) PARTITION BY toYYYYMM(finished_at) ORDER BY (project_id, test, finished_at, run_id, row_number)`,
  `CREATE TABLE IF NOT EXISTS steps (
    run_id UUID,
    project_id UUID,
    project LowCardinality(String),
    environment LowCardinality(String),
    commit String,
    finished_at DateTime64(3, 'UTC'),
    test String,
    flow_id String,
    row_number UInt32,
    step_id String,
    position UInt32,
    phase LowCardinality(String),
    channel LowCardinality(String),
    status LowCardinality(String),
    attempts UInt16,
    duration_ms UInt64,
    copied_at DateTime64(3, 'UTC')
  ) ENGINE = ReplacingMergeTree(copied_at) PARTITION BY toYYYYMM(finished_at) ORDER BY (project_id, test, step_id, finished_at, run_id, position)`,
  `CREATE TABLE IF NOT EXISTS load_slices (
    run_id UUID,
    project_id UUID,
    project LowCardinality(String),
    environment LowCardinality(String),
    commit String,
    finished_at DateTime64(3, 'UTC'),
    test String,
    step_id String,
    position UInt32,
    at UInt32,
    requests UInt32,
    failed UInt32,
    throughput Float64,
    p50 Float64,
    p95 Float64,
    max Float64,
    copied_at DateTime64(3, 'UTC')
  ) ENGINE = ReplacingMergeTree(copied_at) PARTITION BY toYYYYMM(finished_at) ORDER BY (project_id, test, step_id, finished_at, run_id, position, at)`,
];

/** Runs looked at in one sweep. */
const BATCH = 50;
/** Refusals of one run's rows before it is marked copied anyway. */
const MAX_FAILURES = 5;
/** The longest wait between tries while ClickHouse is down. */
const MAX_WAIT_MS = 5 * 60_000;

/** The rows one finished run becomes. */
export interface TrendRows {
  runs: Record<string, unknown>[];
  tests: Record<string, unknown>[];
  steps: Record<string, unknown>[];
  load_slices: Record<string, unknown>[];
}

/** A test's status from its steps: failed when one failed, error when one errored, passed when one passed, else skipped. */
function testStatus(statuses: string[]): string {
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('error') || statuses.includes('not_compiled')) return 'error';
  if (statuses.includes('passed')) return 'passed';
  return 'skipped';
}

/** Reads a finished run from Postgres as ClickHouse rows; undefined when the run is gone or not finished. */
export async function trendRows(db: Db, runId: string, copiedAt = new Date()): Promise<TrendRows | undefined> {
  const run = await db
    .selectFrom('runs')
    .innerJoin('projects', 'projects.id', 'runs.project_id')
    .select(['runs.id', 'runs.project_id', 'projects.slug', 'runs.environment_name', 'runs.trigger', 'runs.commit', 'runs.status', 'runs.queued_at', 'runs.started_at', 'runs.finished_at'])
    .where('runs.id', '=', runId)
    .executeTakeFirst();
  if (!run?.finished_at) return undefined;
  const steps = await db
    .selectFrom('run_steps')
    .select(['position', 'flow_id', 'flow_file', 'row_number', 'row_label', 'phase', 'step_id', 'channel', 'status', 'attempts', 'duration_ms', 'evidence'])
    .where('run_id', '=', runId)
    .orderBy('position')
    .execute();

  const finished = run.finished_at.toISOString();
  const copied = copiedAt.toISOString();
  const shared = { run_id: run.id, project_id: run.project_id, project: run.slug, environment: run.environment_name ?? '', commit: run.commit ?? '', finished_at: finished };
  const testOf = (s: (typeof steps)[number]): string => s.flow_file ?? s.flow_id;

  const tests = new Map<string, { test: string; flow_id: string; row_number: number; row_label: string; statuses: string[]; duration: number }>();
  const stepRows: Record<string, unknown>[] = [];
  const sliceRows: Record<string, unknown>[] = [];
  for (const s of steps) {
    const test = testOf(s);
    const row = s.row_number ?? 0;
    const key = `${test}\u0000${row}`;
    const t = tests.get(key) ?? { test, flow_id: s.flow_id, row_number: row, row_label: s.row_label ?? '', statuses: [], duration: 0 };
    t.statuses.push(s.status);
    t.duration += s.duration_ms;
    tests.set(key, t);
    stepRows.push({ ...shared, test, flow_id: s.flow_id, row_number: row, step_id: s.step_id, position: s.position, phase: s.phase, channel: s.channel, status: s.status, attempts: s.attempts, duration_ms: s.duration_ms, copied_at: copied });
    if (s.channel !== 'perf') continue;
    for (const e of s.evidence as { contentType?: string; content?: string }[]) {
      if (e?.contentType !== PERF_RESULTS_TYPE || typeof e.content !== 'string') continue;
      let results: Partial<LoadTestResults>;
      try {
        results = JSON.parse(e.content) as Partial<LoadTestResults>;
      } catch {
        continue;
      }
      for (const b of Array.isArray(results.series) ? results.series : []) {
        sliceRows.push({ ...shared, test, step_id: s.step_id, position: s.position, at: b.at, requests: b.requests, failed: b.failed, throughput: b.throughput, p50: b.p50, p95: b.p95, max: b.max, copied_at: copied });
      }
    }
  }
  const started = run.started_at ?? run.queued_at;
  return {
    runs: [
      {
        run_id: run.id,
        project_id: run.project_id,
        project: run.slug,
        environment: run.environment_name ?? '',
        trigger: run.trigger,
        commit: run.commit ?? '',
        status: run.status,
        queued_at: run.queued_at.toISOString(),
        started_at: run.started_at?.toISOString() ?? null,
        finished_at: finished,
        duration_ms: Math.max(0, run.finished_at.getTime() - started.getTime()),
        tests: tests.size,
        steps: steps.length,
        failed_steps: steps.filter((s) => s.status === 'failed' || s.status === 'error').length,
        copied_at: copied,
      },
    ],
    tests: [...tests.values()].map((t) => ({ ...shared, test: t.test, flow_id: t.flow_id, row_number: t.row_number, row_label: t.row_label, status: testStatus(t.statuses), steps: t.statuses.length, duration_ms: t.duration, copied_at: copied })),
    steps: stepRows,
    load_slices: sliceRows,
  };
}

/** Writes one run's rows; the run row goes last, so a run in `runs` has all its other rows. */
export async function writeTrendRows(clickhouse: ClickHouse, rows: TrendRows): Promise<void> {
  await clickhouse.insert('steps', rows.steps);
  await clickhouse.insert('load_slices', rows.load_slices);
  await clickhouse.insert('tests', rows.tests);
  await clickhouse.insert('runs', rows.runs);
}

@Injectable()
export class RunCopier implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('RunCopier');
  private readonly clickhouse: ClickHouse | undefined;
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<unknown> | undefined;
  private tablesReady = false;
  /** While ClickHouse is down: how long to wait, and until when. */
  private waitMs = 0;
  private retryAt = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(ConnectorOutbox) private readonly outbox: ConnectorOutbox,
    @Inject(API_CONFIG) config: ApiConfig,
  ) {
    this.clickhouse = config.clickhouse ? new ClickHouse(config.clickhouse) : undefined;
  }

  onApplicationBootstrap(): void {
    if (!this.clickhouse) return;
    this.logger.log(`Copying finished runs to ClickHouse at ${this.clickhouse.describe()} for trends.`);
    this.timer = setInterval(() => {
      this.sweeping ??= this.copyFinishedRuns()
        .catch((err: unknown) => this.logger.warn(`Copying runs to ClickHouse failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** ClickHouse could not take the rows: wait longer each time, and say so once. */
  private down(err: unknown): void {
    if (this.waitMs === 0) this.logger.warn(`${err instanceof Error ? err.message : String(err)} Finished runs are copied when it answers again; nothing is lost.`);
    this.waitMs = Math.min(MAX_WAIT_MS, Math.max(this.outbox.pollMs, this.waitMs * 2));
    this.retryAt = Date.now() + this.waitMs;
  }

  /** Copies finished runs not copied yet, oldest first; returns how many were copied. */
  async copyFinishedRuns(): Promise<number> {
    const clickhouse = this.clickhouse;
    if (!clickhouse || Date.now() < this.retryAt) return 0;
    try {
      if (!this.tablesReady) {
        for (const statement of TABLES) await clickhouse.command(statement);
        this.tablesReady = true;
      }
    } catch (err) {
      this.down(err);
      return 0;
    }
    const pending = await this.db
      .selectFrom('runs')
      .select(['id', 'trends_failures'])
      .where('trends_at', 'is', null)
      .where('finished_at', 'is not', null)
      .orderBy('finished_at')
      .limit(BATCH)
      .execute();
    let copied = 0;
    for (const r of pending) {
      try {
        const rows = await trendRows(this.db, r.id);
        if (rows) await writeTrendRows(clickhouse, rows);
        await this.db.updateTable('runs').set({ trends_at: new Date() }).where('id', '=', r.id).execute();
        copied++;
      } catch (err) {
        if (err instanceof ClickHouseError && !err.refused) {
          this.down(err);
          return copied;
        }
        // These rows, or this run, cannot be copied: count it, and after a few tries let the others go on.
        const failures = r.trends_failures + 1;
        const giveUp = failures >= MAX_FAILURES;
        this.logger.warn(`Run ${r.id} could not be copied to ClickHouse${giveUp ? `, so it is left out of trends after ${failures} tries` : ''}: ${err instanceof Error ? err.message : String(err)}`);
        await this.db.updateTable('runs').set({ trends_failures: failures, ...(giveUp ? { trends_at: new Date() } : {}) }).where('id', '=', r.id).execute();
      }
    }
    if (this.waitMs > 0) this.logger.log('ClickHouse answers again; copying finished runs.');
    this.waitMs = 0;
    this.retryAt = 0;
    return copied;
  }
}
