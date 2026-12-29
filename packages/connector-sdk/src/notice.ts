/**
 * A finished run in plain words, as chat connectors (Slack, build plan 14.1; Microsoft Teams, 14.2) post it.
 * The API builds one when a project's notification rule matches a run (ADR 0051); each connector only formats it.
 */

/**
 * Why the message is sent: the run failed, it passed after a failure, it finished (rule `every_run`), or someone
 * pressed "Send a test message" (`test`: no run; `startedBy` names who sent it).
 */
export type RunNoticeEvent = 'failed' | 'recovered' | 'finished' | 'test';

/** One failing test, in a line. */
export interface RunNoticeTest {
  /** The test's file, or its flow id when it has no file. */
  test: string;
  flowName: string;
  /** The failing step, as the test names it; null when the test could not run. */
  step: string | null;
  /** Why it failed, in plain words. */
  cause: string;
}

export interface RunNotice {
  event: RunNoticeEvent;
  runId: string;
  /** The project's slug and name. */
  project: string;
  projectName: string;
  /** The run's status: passed, failed, error, incomplete or cancelled. */
  status: string;
  environment: string | null;
  /** How the run started, for example "A schedule" or "amina". */
  startedBy: string;
  /** Tests (flows) by outcome. */
  tests: { total: number; passed: number; failed: number };
  durationMs: number | null;
  /** Why a run ended in error, in plain words; null otherwise. */
  message: string | null;
  /** The first failing tests, at most MAX_NOTICE_TESTS; `moreFailing` counts the rest. */
  failing: RunNoticeTest[];
  moreFailing: number;
  /** The run in the studio; null when CW_STUDIO_URL is not set. */
  runUrl: string | null;
  finishedAt: string;
}

/** The notice for "Send a test message": no run, no tests, sent by `sentBy`. */
export function testNotice(project: { slug: string; name: string }, sentBy: string, at = new Date()): RunNotice {
  return {
    event: 'test',
    runId: '',
    project: project.slug,
    projectName: project.name,
    status: 'passed',
    environment: null,
    startedBy: sentBy,
    tests: { total: 0, passed: 0, failed: 0 },
    durationMs: null,
    message: null,
    failing: [],
    moreFailing: 0,
    runUrl: null,
    finishedAt: at.toISOString(),
  };
}

/** How many failing tests a message lists by name. */
export const MAX_NOTICE_TESTS = 5;

/** The notice's headline, such as `Payments: the run failed in staging (2 of 5 tests failed)`. */
export function noticeHeadline(n: RunNotice): string {
  if (n.event === 'test') return `${n.projectName}: a test message from Chainwright. Finished runs will post here by the project's rules`;
  const where = n.environment ? ` in ${n.environment}` : '';
  const counts = n.tests.total > 0 ? ` (${n.tests.failed > 0 ? `${n.tests.failed} of ${n.tests.total} tests failed` : `${n.tests.passed} of ${n.tests.total} tests passed`})` : '';
  const what =
    n.event === 'recovered'
      ? `the run passed again${where}`
      : n.status === 'passed'
        ? `the run passed${where}`
        : n.status === 'error'
          ? `the run could not finish${where}`
          : n.status === 'cancelled'
            ? `the run was cancelled${where}`
            : n.status === 'incomplete'
              ? `the run did not complete${where}`
              : `the run failed${where}`;
  return `${n.projectName}: ${what}${counts}`;
}

/** A duration in plain words: `850 ms`, `12 s`, `3 min 4 s`. */
export function noticeDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
}
