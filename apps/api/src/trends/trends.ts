/**
 * Trends and flakiness (build plan 21.2, ADR 0064), read from the runs copied to ClickHouse: each test's pass rate and
 * duration over time, its steps', and a flakiness score.
 *
 * A test is flaky when it both passed and failed on the same commit. Projects that read a plain folder have no commit,
 * so for them a result that differs from the ones just before and after it (a failure between two passes, or a pass
 * between two failures) is what counts; one such result is not enough, two or more are. Data rows of a test are judged
 * separately, so a row that always fails next to one that always passes is not flaky.
 */
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { findProject } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { ClickHouse, ClickHouseError } from './clickhouse.js';

/** Results that count: skipped steps and tests are left out; an error counts as not passing. */
export type Outcome = 'passed' | 'failed';

export interface CommitResults {
  commit: string;
  passed: number;
  failed: number;
  /** The runs on this commit, oldest first. */
  runIds: string[];
}

export interface Flakiness {
  flaky: boolean;
  /** 0 to 1: the share of commits run more than once with mixed results, or of results unlike both neighbours. */
  score: number;
  /** `commit` when the test's runs record commits, `sequence` when they do not; null with too few results to say. */
  basis: 'commit' | 'sequence' | null;
  /** Commits it both passed and failed on, newest first (at most five). */
  commits: CommitResults[];
  /** Results unlike the ones just before and after them (sequence basis). */
  flips: number;
}

/** How flaky one data row of a test is, from its results on each commit and, without commits, its results in order. */
export function flakiness(byCommit: CommitResults[], sequence: Outcome[]): Flakiness {
  const repeated = byCommit.filter((c) => c.passed + c.failed >= 2);
  if (repeated.length > 0) {
    const mixed = repeated.filter((c) => c.passed > 0 && c.failed > 0);
    return { flaky: mixed.length > 0, score: round(mixed.length / repeated.length), basis: 'commit', commits: mixed.slice(-5).reverse(), flips: 0 };
  }
  if (sequence.length < 3) return { flaky: false, score: 0, basis: null, commits: [], flips: 0 };
  let flips = 0;
  for (let i = 1; i < sequence.length - 1; i++) {
    if (sequence[i] !== sequence[i - 1] && sequence[i - 1] === sequence[i + 1]) flips++;
  }
  return { flaky: flips >= 2, score: round(flips / (sequence.length - 2)), basis: 'sequence', commits: [], flips };
}

/** A test's flakiness from its data rows': the flakiest row decides (flaky first, then the higher score). */
export function combine(rows: Flakiness[]): Flakiness {
  const rank = (f: Flakiness): number[] => [f.flaky ? 1 : 0, f.score, f.basis === null ? 0 : 1];
  const worse = (a: Flakiness, b: Flakiness): boolean => {
    const [x, y] = [rank(a), rank(b)];
    const i = x.findIndex((v, k) => v !== y[k]);
    return i >= 0 && (x[i] as number) > (y[i] as number);
  };
  return rows.reduce((worst, r) => (worse(r, worst) ? r : worst), { flaky: false, score: 0, basis: null, commits: [], flips: 0 } as Flakiness);
}

const round = (n: number): number => Math.round(n * 1000) / 1000;
/** ClickHouse's "2026-12-30 10:03:00.123" (UTC) as ISO 8601. */
const isoTime = (t: string): string => new Date(`${t.replace(' ', 'T')}Z`).toISOString();

export const TrendsQuery = z.strictObject({
  days: z.coerce.number().int().min(1, 'days is at least 1').max(365, 'days is at most 365').optional(),
  environment: z.string().trim().min(1, 'environment names an environment; leave it out for all of them').max(200).optional(),
});
type TrendsQuery = z.infer<typeof TrendsQuery>;

export const StepTrendsQuery = TrendsQuery.extend({
  test: z.string({ error: 'test names the test: its flow file, as GET .../trends lists it' }).trim().min(1, 'test names the test: its flow file, as GET .../trends lists it').max(1000),
});
type StepTrendsQuery = z.infer<typeof StepTrendsQuery>;

export interface DayTrend {
  /** YYYY-MM-DD, UTC. */
  day: string;
  results: number;
  passed: number;
  /** passed / results. */
  passRate: number;
  medianMs: number;
  p95Ms: number;
}

export interface TestTrend {
  /** The flow file, or the flow id when it has none. */
  test: string;
  flowId: string;
  results: number;
  passed: number;
  failed: number;
  passRate: number;
  durationMs: { median: number; p95: number };
  last: { status: Outcome; at: string; runId: string };
  /** The newest results, up to ten, newest first: one per run and data row. */
  recent: { status: Outcome; at: string; runId: string; row: number }[];
  daily: DayTrend[];
  flakiness: Flakiness;
}

export interface Trends {
  days: number;
  environment: string | null;
  /** Environments with results in the window, for choosing one. */
  environments: string[];
  /** Flaky tests first, then by pass rate, lowest first. */
  tests: TestTrend[];
}

export interface StepTrend {
  stepId: string;
  channel: string;
  /** Its place in the test (the lowest position it ran at). */
  position: number;
  results: number;
  passed: number;
  failed: number;
  passRate: number;
  durationMs: { median: number; p95: number };
  daily: DayTrend[];
}

export interface StepTrends {
  test: string;
  days: number;
  environment: string | null;
  steps: StepTrend[];
}

/** Rows that count: in the project, in the window, in the environment if one is asked for, and not skipped. */
const WHERE = `project_id = {project:UUID} AND finished_at >= now64(3) - toIntervalDay({days:UInt32}) AND status != 'skipped'`;
const IN_ENV = ` AND environment = {environment:String}`;
const PASSED = `countIf(status = 'passed')`;

type Num = number | string;
const n = (v: Num): number => Number(v);

@Controller('projects/:projectId/trends')
export class TrendsController {
  private readonly clickhouse: ClickHouse | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) config: ApiConfig,
  ) {
    this.clickhouse = config.clickhouse ? new ClickHouse(config.clickhouse) : undefined;
  }

  private ready(): ClickHouse {
    if (!this.clickhouse) {
      throw new ApiError(
        503,
        'trends_unavailable',
        'Trends need ClickHouse, and this API has none. Set CW_CLICKHOUSE_HOST (and its user and password) on the API; in Docker Compose, start the analytics profile and set CW_CLICKHOUSE_HOST=clickhouse in .env. Finished runs are copied there within seconds, older ones too.',
      );
    }
    return this.clickhouse;
  }

  private async read<T>(select: string, params: Record<string, string | number>): Promise<T[]> {
    try {
      return await this.ready().query<T>(select, params);
    } catch (err) {
      if (err instanceof ClickHouseError) {
        // Before the first run is copied the tables may not exist yet: that is no trends, not an error.
        if (/UNKNOWN_TABLE|Unknown table|doesn't exist/.test(err.message)) return [];
        throw new ApiError(503, 'trends_unavailable', `Trends could not be read: ${err.message}`);
      }
      throw err;
    }
  }

  @Get()
  async tests(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Query(new ZodPipe(TrendsQuery, 'query string')) query: TrendsQuery): Promise<Trends> {
    const project = await findProject(this.db, ref, principal);
    this.ready();
    const days = query.days ?? 30;
    const params = { project: project.id, days, ...(query.environment ? { environment: query.environment } : {}) };
    const where = WHERE + (query.environment ? IN_ENV : '');

    const [totals, daily, commits, sequences, environments, recent] = await Promise.all([
      this.read<{ test: string; flow_id: string; results: Num; passed: Num; median: Num; p95: Num; last_status: string; last_at: string; last_run: string }>(
        `SELECT test, any(flow_id) AS flow_id, count() AS results, ${PASSED} AS passed,
          round(quantile(0.5)(duration_ms)) AS median, round(quantile(0.95)(duration_ms)) AS p95,
          argMax(status, (finished_at, run_id)) AS last_status, toString(max(finished_at)) AS last_at, toString(argMax(run_id, (finished_at, run_id))) AS last_run
        FROM tests FINAL WHERE ${where} GROUP BY test`,
        params,
      ),
      this.read<{ test: string; day: string; results: Num; passed: Num; median: Num; p95: Num }>(
        `SELECT test, toString(toDate(finished_at)) AS day, count() AS results, ${PASSED} AS passed,
          round(quantile(0.5)(duration_ms)) AS median, round(quantile(0.95)(duration_ms)) AS p95
        FROM tests FINAL WHERE ${where} GROUP BY test, day ORDER BY test, day`,
        params,
      ),
      this.read<{ test: string; row_number: Num; commit: string; passed: Num; failed: Num; runs: string[] }>(
        `SELECT test, row_number, commit, ${PASSED} AS passed, countIf(status != 'passed') AS failed,
          arrayMap(x -> toString(x.2), arraySort(groupArray((finished_at, run_id)))) AS runs
        FROM tests FINAL WHERE ${where} AND commit != '' GROUP BY test, row_number, commit ORDER BY test, row_number, max(finished_at)`,
        params,
      ),
      this.read<{ test: string; row_number: Num; outcomes: string[] }>(
        `SELECT test, row_number, arrayMap(x -> x.3, arraySort(groupArray((finished_at, run_id, if(status = 'passed', 'passed', 'failed'))))) AS outcomes
        FROM tests FINAL WHERE ${where} AND commit = '' GROUP BY test, row_number`,
        params,
      ),
      this.read<{ environment: string }>(
        `SELECT DISTINCT environment FROM tests FINAL WHERE project_id = {project:UUID} AND finished_at >= now64(3) - toIntervalDay({days:UInt32}) AND environment != '' ORDER BY environment`,
        { project: project.id, days },
      ),
      this.read<{ test: string; results: [string, string, string, Num][] }>(
        `SELECT test, arraySlice(arrayReverseSort(groupArray((toString(finished_at), toString(run_id), status, row_number))), 1, 10) AS results
        FROM tests FINAL WHERE ${where} GROUP BY test`,
        params,
      ),
    ]);
    const recentOf = new Map(recent.map((r) => [r.test, r.results.map(([at, runId, status, row]) => ({ status: (status === 'passed' ? 'passed' : 'failed') as Outcome, at: isoTime(at), runId, row: n(row) }))]));

    const rows = new Map<string, Map<number, { commits: CommitResults[]; sequence: Outcome[] }>>();
    const rowOf = (test: string, row: number): { commits: CommitResults[]; sequence: Outcome[] } => {
      const byRow = rows.get(test) ?? new Map<number, { commits: CommitResults[]; sequence: Outcome[] }>();
      rows.set(test, byRow);
      const r = byRow.get(row) ?? { commits: [], sequence: [] };
      byRow.set(row, r);
      return r;
    };
    for (const c of commits) rowOf(c.test, n(c.row_number)).commits.push({ commit: c.commit, passed: n(c.passed), failed: n(c.failed), runIds: c.runs });
    for (const s of sequences) rowOf(s.test, n(s.row_number)).sequence = s.outcomes as Outcome[];

    const days_ = new Map<string, DayTrend[]>();
    for (const d of daily) {
      const list = days_.get(d.test) ?? [];
      list.push({ day: d.day, results: n(d.results), passed: n(d.passed), passRate: round(n(d.passed) / n(d.results)), medianMs: n(d.median), p95Ms: n(d.p95) });
      days_.set(d.test, list);
    }
    const tests: TestTrend[] = totals.map((t) => ({
      test: t.test,
      flowId: t.flow_id,
      results: n(t.results),
      passed: n(t.passed),
      failed: n(t.results) - n(t.passed),
      passRate: round(n(t.passed) / n(t.results)),
      durationMs: { median: n(t.median), p95: n(t.p95) },
      last: { status: t.last_status === 'passed' ? 'passed' : 'failed', at: isoTime(t.last_at), runId: t.last_run },
      recent: recentOf.get(t.test) ?? [],
      daily: days_.get(t.test) ?? [],
      flakiness: combine([...(rows.get(t.test)?.values() ?? [])].map((r) => flakiness(r.commits, r.sequence))),
    }));
    tests.sort((a, b) => Number(b.flakiness.flaky) - Number(a.flakiness.flaky) || a.passRate - b.passRate || a.test.localeCompare(b.test));
    return { days, environment: query.environment ?? null, environments: environments.map((e) => e.environment), tests };
  }

  @Get('steps')
  async steps(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Query(new ZodPipe(StepTrendsQuery, 'query string')) query: StepTrendsQuery): Promise<StepTrends> {
    const project = await findProject(this.db, ref, principal);
    this.ready();
    const days = query.days ?? 30;
    const params = { project: project.id, days, test: query.test, ...(query.environment ? { environment: query.environment } : {}) };
    const where = `${WHERE} AND test = {test:String}${query.environment ? IN_ENV : ''}`;
    const [totals, daily] = await Promise.all([
      this.read<{ step_id: string; channel: string; position: Num; results: Num; passed: Num; median: Num; p95: Num }>(
        `SELECT step_id, any(channel) AS channel, min(position) AS position, count() AS results, ${PASSED} AS passed,
          round(quantile(0.5)(duration_ms)) AS median, round(quantile(0.95)(duration_ms)) AS p95
        FROM steps FINAL WHERE ${where} GROUP BY step_id ORDER BY position, step_id`,
        params,
      ),
      this.read<{ step_id: string; day: string; results: Num; passed: Num; median: Num; p95: Num }>(
        `SELECT step_id, toString(toDate(finished_at)) AS day, count() AS results, ${PASSED} AS passed,
          round(quantile(0.5)(duration_ms)) AS median, round(quantile(0.95)(duration_ms)) AS p95
        FROM steps FINAL WHERE ${where} GROUP BY step_id, day ORDER BY step_id, day`,
        params,
      ),
    ]);
    if (totals.length === 0) {
      throw new ApiError(404, 'test_not_found', `Test "${query.test}" has no results in the last ${days} days${query.environment ? ` in ${query.environment}` : ''}. GET /v1/projects/${project.slug}/trends lists the tests that do.`);
    }
    return {
      test: query.test,
      days,
      environment: query.environment ?? null,
      steps: totals.map((s) => ({
        stepId: s.step_id,
        channel: s.channel,
        position: n(s.position),
        results: n(s.results),
        passed: n(s.passed),
        failed: n(s.results) - n(s.passed),
        passRate: round(n(s.passed) / n(s.results)),
        durationMs: { median: n(s.median), p95: n(s.p95) },
        daily: daily
          .filter((d) => d.step_id === s.step_id)
          .map((d) => ({ day: d.day, results: n(d.results), passed: n(d.passed), passRate: round(n(d.passed) / n(d.results)), medianMs: n(d.median), p95Ms: n(d.p95) })),
      })),
    };
  }
}
