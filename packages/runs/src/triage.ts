/**
 * Triage of failed runs (build plan 12.5, ADR 0048 section 6). After a run finishes with failed or errored tests,
 * each failing test is classified from its first failing step, its message, its evidence, the heal result and its
 * recent results in the same environment. This module holds the rules, which need no model; failures no rule fits
 * stay "Not classified" until the model (12.5b) looks at them. Triage never changes a run's result.
 */
import type { HealResult } from '@chainwright/engine';
import type { Db, TriageCategory } from '@chainwright/store';

/** A rule's answer is this sure (ADR 0048). */
export const RULE_CONFIDENCE = 0.9;
/** How many earlier results of the test, in the same environment, triage reads. */
export const HISTORY_RUNS = 20;

export interface TriageStep {
  /** The test: its flow file, or its flow id when it has none. */
  test: string;
  stepId: string;
  channel: string;
  status: string;
  /** Masked like everything stored. */
  message: string | null;
  assertions: { path: string; expected?: unknown; actual?: unknown; pass: boolean; message?: string }[];
  heal: HealResult | null;
  /** Evidence entries as stored: kind, label, and text content when it is kept inline. */
  evidence: { kind?: string; label?: string; content?: string }[];
}

/** One earlier result of the test in the same environment, newest first. */
export interface TriageHistory {
  runId: string;
  outcome: 'passed' | 'failed';
  /** The first failing step of a failed result. */
  stepId: string | null;
}

export interface Triage {
  test: string;
  stepId: string;
  /** Null when nothing classified the failure. */
  category: TriageCategory | null;
  confidence: number | null;
  summary: string;
  evidence: string[];
  nextStep: string | null;
  source: 'rule' | 'model' | 'none';
  rule: string | null;
}

/** Failures that mean the system under test, or the way to it, is down: nothing the test or the product decides. */
const UNREACHABLE =
  /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|getaddrinfo)\b|net::ERR_(CONNECTION_(REFUSED|RESET|CLOSED|TIMED_OUT)|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|CERT_\w+|SSL_\w+)|certificate|\bTLS\b|\bSSL\b/i;
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** A target in words: `button "Sign in"`, `label "Agent ID"`, `css "#go"`. */
function targetWords(t: unknown): string {
  if (typeof t === 'string') return `css "${t}"`;
  if (!t || typeof t !== 'object') return String(t);
  const o = t as Record<string, unknown>;
  if (typeof o['role'] === 'string') return o['name'] !== undefined ? `${o['role']} "${String(o['name'])}"` : o['role'];
  for (const key of ['label', 'testId', 'placeholder', 'text', 'title', 'alt', 'css']) if (o[key] !== undefined) return `${key} "${String(o[key])}"`;
  return JSON.stringify(t);
}

/** The status a 502, 503 or 504 came back with, from the step's checks or its response evidence. */
function gatewayStatus(step: TriageStep): number | undefined {
  for (const a of step.assertions) {
    if (a.path === 'status' && typeof a.actual === 'number' && GATEWAY_STATUSES.has(a.actual)) return a.actual;
  }
  for (const e of step.evidence) {
    const status = e.kind === 'response' ? Number(/^(\d{3}) /.exec(e.label ?? '')?.[1]) : NaN;
    if (GATEWAY_STATUSES.has(status)) return status;
  }
  return undefined;
}

const short = (text: string, max = 300): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Classifies a failure by the rules of ADR 0048, in order; undefined when none fits. */
export function triageByRules(step: TriageStep, history: readonly TriageHistory[], environment: string | null): Triage | undefined {
  const base = { test: step.test, stepId: step.stepId, confidence: RULE_CONFIDENCE, source: 'rule' as const };
  const where = environment ? `the ${environment} environment` : 'the system under test';

  const message = step.message ?? '';
  if (UNREACHABLE.test(message)) {
    return {
      ...base,
      category: 'environment',
      rule: 'unreachable',
      summary: `Step ${step.stepId} could not reach ${where}: the connection failed before the product could answer.`,
      evidence: [short(message)],
      nextStep: `Check that ${where} is up and reachable from where the tests run, then run them again.`,
    };
  }
  const status = gatewayStatus(step);
  if (status !== undefined) {
    return {
      ...base,
      category: 'environment',
      rule: 'gateway_status',
      summary: `Step ${step.stepId} got ${status} from ${where}: a server in front of the product could not serve the request.`,
      evidence: [`HTTP ${status}`, ...(message ? [short(message)] : [])],
      nextStep: `Check that ${where} and the services behind it are up, then run the tests again.`,
    };
  }

  const candidate = step.heal?.candidate;
  if (step.heal && candidate) {
    return {
      ...base,
      category: 'test_needs_update',
      rule: 'heal_candidate',
      summary: `${targetWords(step.heal.from)} is no longer on the page; it is most likely ${candidate.description} now (match ${Math.round(candidate.score * 100)}%).`,
      evidence: candidate.evidence.slice(0, 5),
      nextStep: 'Review the proposed fix (Proposed fixes in the studio); accepting it updates the test.',
    };
  }

  // Failed at this step before, and passed again after that: the failure comes and goes.
  const sameEarlier = history.findIndex((h) => h.outcome === 'failed' && h.stepId === step.stepId);
  const passedSince = sameEarlier > 0 && history.slice(0, sameEarlier).some((h) => h.outcome === 'passed');
  if (passedSince) {
    const failures = history.filter((h) => h.outcome === 'failed' && h.stepId === step.stepId).length;
    const passes = history.filter((h) => h.outcome === 'passed').length;
    return {
      ...base,
      category: 'flaky',
      rule: 'flaky_history',
      summary: `Step ${step.stepId} failed like this before and the test passed again afterwards: in its last ${history.length} results in ${where}, it failed here ${failures} ${failures === 1 ? 'time' : 'times'} and passed ${passes}.`,
      evidence: [short(message || 'A check failed.')],
      nextStep: 'Look for timing, waits or test data shared with other tests; run it again to see whether it passes.',
    };
  }
  return undefined;
}

/** The answer for a failure nothing classified. */
export function notClassified(step: Pick<TriageStep, 'test' | 'stepId' | 'message'>): Triage {
  return {
    test: step.test,
    stepId: step.stepId,
    category: null,
    confidence: null,
    summary: 'Not classified: no rule fits this failure.',
    evidence: step.message ? [short(step.message)] : [],
    nextStep: null,
    source: 'none',
    rule: null,
  };
}

const FAILED = new Set(['failed', 'error']);

/** The first failing step of each failing test of a run, in run order. */
export async function failingSteps(db: Db, runId: string): Promise<TriageStep[]> {
  const rows = await db
    .selectFrom('run_steps')
    .select(['flow_file', 'flow_id', 'step_id', 'channel', 'status', 'message', 'outputs', 'evidence'])
    .where('run_id', '=', runId)
    .where('status', 'in', ['failed', 'error'])
    .orderBy('position')
    .execute();
  const out = new Map<string, TriageStep>();
  for (const r of rows) {
    const test = r.flow_file ?? r.flow_id;
    if (out.has(test)) continue;
    const outputs = r.outputs as { assertions?: TriageStep['assertions']; heal?: HealResult };
    out.set(test, {
      test,
      stepId: r.step_id,
      channel: r.channel,
      status: r.status,
      message: r.message,
      assertions: outputs.assertions ?? [],
      heal: outputs.heal ?? null,
      evidence: (r.evidence as TriageStep['evidence']) ?? [],
    });
  }
  return [...out.values()];
}

/** The test's results in the runs of the same project and environment that finished before `runId`, newest first. */
export async function testHistory(db: Db, run: { id: string; projectId: string; environment: string | null; finishedAt: Date }, test: string): Promise<TriageHistory[]> {
  let runs = db
    .selectFrom('runs')
    .select(['runs.id', 'runs.finished_at'])
    .where('runs.project_id', '=', run.projectId)
    .where('runs.id', '<>', run.id)
    .where('runs.finished_at', 'is not', null)
    .where('runs.finished_at', '<=', run.finishedAt)
    .where((eb) => eb.exists(eb.selectFrom('run_steps').select('run_steps.id').whereRef('run_steps.run_id', '=', 'runs.id').where((w) => w.fn.coalesce('run_steps.flow_file', 'run_steps.flow_id'), '=', test)));
  runs = run.environment === null ? runs.where('runs.environment_name', 'is', null) : runs.where('runs.environment_name', '=', run.environment);
  const recent = await runs.orderBy('runs.finished_at', 'desc').limit(HISTORY_RUNS).execute();
  if (recent.length === 0) return [];
  const steps = await db
    .selectFrom('run_steps')
    .select(['run_id', 'step_id', 'status'])
    .where(
      'run_id',
      'in',
      recent.map((r) => r.id),
    )
    .where((w) => w.fn.coalesce('flow_file', 'flow_id'), '=', test)
    .orderBy('position')
    .execute();
  return recent.flatMap((r): TriageHistory[] => {
    const mine = steps.filter((s) => s.run_id === r.id);
    const failed = mine.find((s) => FAILED.has(s.status));
    if (failed) return [{ runId: r.id, outcome: 'failed', stepId: failed.step_id }];
    return mine.some((s) => s.status === 'passed') ? [{ runId: r.id, outcome: 'passed', stepId: null }] : [];
  });
}

/**
 * Triages a finished run: classifies each failing test and stores the answers, then marks the run triaged. A run
 * that did not fail is only marked. Safe to call again: a test already triaged keeps its answer.
 */
export async function triageRun(db: Db, runId: string): Promise<Triage[]> {
  const run = await db.selectFrom('runs').select(['id', 'project_id', 'environment_name', 'status', 'finished_at']).where('id', '=', runId).executeTakeFirst();
  if (!run?.finished_at) return [];
  const answers: Triage[] = [];
  if (run.status === 'failed' || run.status === 'error') {
    const place = { id: run.id, projectId: run.project_id, environment: run.environment_name, finishedAt: run.finished_at };
    for (const step of await failingSteps(db, run.id)) {
      const history = await testHistory(db, place, step.test);
      answers.push(triageByRules(step, history, run.environment_name) ?? notClassified(step));
    }
  }
  await db.transaction().execute(async (trx) => {
    for (const a of answers) {
      await trx
        .insertInto('run_triage')
        .values({
          run_id: run.id,
          test: a.test,
          step_id: a.stepId,
          category: a.category,
          confidence: a.confidence,
          summary: a.summary,
          evidence: JSON.stringify(a.evidence),
          next_step: a.nextStep,
          source: a.source,
          rule: a.rule,
        })
        .onConflict((oc) => oc.constraint('run_triage_test').doNothing())
        .execute();
    }
    await trx.updateTable('runs').set({ triaged_at: new Date() }).where('id', '=', run.id).execute();
  });
  return answers;
}
