/**
 * Trends and flaky tests in the studio (build plan 21.3): what GET /v1/projects/:projectId/trends answers (ADR 0064),
 * and how the Trends page shows it.
 */

export type Outcome = 'passed' | 'failed';

export interface Flakiness {
  flaky: boolean;
  score: number;
  basis: 'commit' | 'sequence' | null;
  commits: { commit: string; passed: number; failed: number; runIds: string[] }[];
  flips: number;
}

export interface DayTrend {
  day: string;
  results: number;
  passed: number;
  passRate: number;
  medianMs: number;
  p95Ms: number;
}

export interface TestTrend {
  test: string;
  flowId: string;
  results: number;
  passed: number;
  failed: number;
  passRate: number;
  durationMs: { median: number; p95: number };
  last: { status: Outcome; at: string; runId: string };
  recent: { status: Outcome; at: string; runId: string; row: number }[];
  daily: DayTrend[];
  flakiness: Flakiness;
}

export interface Trends {
  days: number;
  environment: string | null;
  environments: string[];
  tests: TestTrend[];
}

/** The periods the Trends page offers, in days. */
export const TREND_WINDOWS = [7, 30, 90, 365] as const;

/** The period to show: one of TREND_WINDOWS, 30 when the address asks for anything else. */
export function trendWindow(value: string | undefined): number {
  const n = Number(value);
  return (TREND_WINDOWS as readonly number[]).includes(n) ? n : 30;
}

/** One day of the whole project: every test's results that day added up. */
export interface ProjectDay {
  day: string;
  /** Days from the first day of the period, for placing it on a chart. */
  offset: number;
  results: number;
  passed: number;
  passRate: number;
}

/** The project's pass rate by day, oldest first, from each test's days. Days with no results are left out. */
export function projectDays(trends: Pick<Trends, 'tests' | 'days'>, today = new Date()): ProjectDay[] {
  const totals = new Map<string, { results: number; passed: number }>();
  for (const t of trends.tests) {
    for (const d of t.daily) {
      const day = totals.get(d.day) ?? { results: 0, passed: 0 };
      day.results += d.results;
      day.passed += d.passed;
      totals.set(d.day, day);
    }
  }
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - (trends.days - 1) * 86_400_000;
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, t]) => ({ day, offset: Math.round((Date.parse(`${day}T00:00:00Z`) - start) / 86_400_000), results: t.results, passed: t.passed, passRate: t.results ? t.passed / t.results : 0 }));
}

/** Why a test counts as flaky, in words. */
export function flakyLine(f: Flakiness): string {
  if (f.basis === 'commit') {
    const mixed = f.commits.length;
    const where = f.commits
      .slice(0, 3)
      .map((c) => `${c.commit.slice(0, 7)} (${c.passed} passed, ${c.failed} failed)`)
      .join(', ');
    return f.flaky ? `Passed and failed on the same commit: ${where}${mixed > 3 ? ` and ${mixed - 3} more` : ''}.` : 'Passed or failed the same way each time on every commit it ran on more than once.';
  }
  if (f.basis === 'sequence') {
    return f.flaky
      ? `Changed result and changed back ${f.flips} times (these runs record no commit, so the order of results is used).`
      : f.flips === 1
        ? 'Changed result and changed back once; that alone is not counted as flaky.'
        : 'Its results did not keep changing back and forth.';
  }
  return 'Too few results to say.';
}

/** "1 Dec": a day of the chart, from YYYY-MM-DD. */
export function shortDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** The address of the Trends page with a period and environment. */
export function trendsHref(project: string, days: number, environment: string | null): string {
  const q = new URLSearchParams({ days: String(days) });
  if (environment) q.set('environment', environment);
  return `/projects/${encodeURIComponent(project)}/trends?${q.toString()}`;
}
