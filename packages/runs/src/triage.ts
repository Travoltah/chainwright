/**
 * Triage of failed runs (build plan 12.5, ADR 0048 section 6). After a run finishes with failed or errored tests,
 * each failing test is classified from its first failing step, its message, its evidence, the heal result and its
 * recent results in the same environment. The rules come first and need no model; a failure no rule fits goes to
 * the model through the LLM gateway's `triage` route (12.5b), with a JSON Schema for the answer. Failures with the
 * same step and message share one call, and a run makes at most MAX_TRIAGE_CALLS. Triage never changes a result.
 */
import type { HealResult } from '@chainwright/engine';
import type { Db, TriageCategory } from '@chainwright/store';

/** At most this many model calls per run (ADR 0048). */
export const MAX_TRIAGE_CALLS = 10;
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
  /** Its message (masked). */
  message: string | null;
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

/** The answer for a failure nothing classified, saying why. */
export function notClassified(step: Pick<TriageStep, 'test' | 'stepId' | 'message'>, why = 'Not classified: no rule fits this failure.'): Triage {
  return {
    test: step.test,
    stepId: step.stepId,
    category: null,
    confidence: null,
    summary: why,
    evidence: step.message ? [short(step.message)] : [],
    nextStep: null,
    source: 'none',
    rule: null,
  };
}

/**
 * What triage needs of a model: the LLM gateway's client fits (`GatewayClient` from @chainwright/llm), and tests
 * pass a recorded answer. The gateway routes the `triage` task, redacts and budgets the call.
 */
export interface TriageModel {
  complete(request: {
    task: 'triage';
    system: string;
    messages: { role: 'user'; content: string }[];
    json: { name: string; schema: Record<string, unknown> };
    maxTokens?: number;
    effort?: 'low' | 'medium' | 'high';
  }): Promise<{ text: string; stop: string; model: string }>;
}

const CATEGORIES: readonly TriageCategory[] = ['product_bug', 'test_needs_update', 'environment', 'flaky'];

/** The answer the model must give (ADR 0048 section 6). */
export const TRIAGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['category', 'confidence', 'summary', 'evidence', 'next_step'],
  properties: {
    category: { type: 'string', enum: [...CATEGORIES], description: 'What the failure most likely is' },
    confidence: { type: 'number', description: 'How sure, from 0 to 1' },
    summary: { type: 'string', description: 'One plain sentence a tester understands' },
    evidence: { type: 'array', items: { type: 'string' }, description: 'Up to five short points from the inputs that support the category' },
    next_step: { type: 'string', description: 'What to do next, in one sentence' },
  },
};

export const TRIAGE_SYSTEM = `You triage failed automated tests of business processes (payments, mobile money, banking) for the people who maintain them.
Classify the failure of one test into exactly one category:
- product_bug: the system under test behaves wrongly. It returns a wrong value, status or balance, loses data, or breaks a business rule.
- test_needs_update: the product changed on purpose and the test still expects the old behaviour: a renamed button or field, reworded text, a moved page, a new step in the process.
- environment: the system or something it depends on is down, unreachable, misconfigured or slow, or the environment's test data is missing or used up.
- flaky: the test fails some of the time for the same product, for example from timing, waits or data shared with other tests.
Use only the inputs you are given. Recent results matter: a test that passed until now and fails on a wrong value points to the product; one that fails and passes in turn points to flakiness.
Give a confidence from 0 to 1, a one-sentence summary in plain words, up to five short evidence points taken from the inputs, and one next step.`;

const EXCERPT_CHARS = 1500;

/** The evidence a model reads: text kept inline, as short excerpts. Screenshots are not sent. */
function evidenceText(step: TriageStep): { kind: string; label: string; excerpt: string }[] {
  return step.evidence
    .filter((e) => e.kind !== 'screenshot' && e.kind !== 'video' && e.kind !== 'trace' && typeof e.content === 'string' && e.content.length > 0)
    .slice(0, 6)
    .map((e) => ({ kind: e.kind ?? 'log', label: e.label ?? '', excerpt: short(e.content ?? '', EXCERPT_CHARS) }));
}

/** Facts from the history and the heal result that point somewhere, for the model. */
export function triageHints(step: TriageStep, history: readonly TriageHistory[]): string[] {
  const hints: string[] = [];
  if (history.length > 0) {
    const passes = history.filter((h) => h.outcome === 'passed').length;
    const last = history[0];
    hints.push(
      `In its last ${history.length} results in this environment the test passed ${passes} ${passes === 1 ? 'time' : 'times'}; the one before this ${last?.outcome === 'passed' ? 'passed' : `failed at step ${last?.stepId ?? '?'}`}.`,
    );
  } else hints.push('This is the first result of the test in this environment.');
  if (step.heal && !step.heal.candidate) {
    const best = step.heal.best.map((b) => `${b.description} (${Math.round(b.score * 100)}%)`).join(', ');
    hints.push(`An element the step uses was missing and healing found no clear match${best ? `; the closest were ${best}` : ''}.`);
  }
  return hints;
}

/** The user message: everything triage knows about the failure, as JSON. */
export function triageInput(step: TriageStep, history: readonly TriageHistory[], environment: string | null): string {
  const failedChecks = step.assertions.filter((a) => !a.pass).slice(0, 10).map((a) => ({ check: a.path, expected: a.expected, actual: a.actual }));
  return JSON.stringify(
    {
      test: step.test,
      environment,
      step: {
        id: step.stepId,
        channel: step.channel,
        status: step.status,
        message: step.message,
        failedChecks,
        ...(step.heal ? { heal: { action: step.heal.action + 1, missing: targetWords(step.heal.from), closest: step.heal.best.slice(0, 3) } } : {}),
      },
      evidence: evidenceText(step),
      history: history.map((h) => ({ outcome: h.outcome, ...(h.outcome === 'failed' ? { step: h.stepId, message: h.message ? short(h.message) : null } : {}) })),
      hints: triageHints(step, history),
    },
    null,
    2,
  );
}

/** Reads the model's answer; throws a plain message when it does not fit the schema. */
export function readTriageAnswer(text: string, step: Pick<TriageStep, 'test' | 'stepId'>): Triage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('the answer was not JSON');
  }
  const a = (raw ?? {}) as Record<string, unknown>;
  const category = a['category'];
  if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) throw new Error(`"${String(category)}" is not a triage category`);
  if (typeof a['summary'] !== 'string' || !a['summary'].trim()) throw new Error('the answer has no summary');
  const confidence = typeof a['confidence'] === 'number' && Number.isFinite(a['confidence']) ? Math.min(1, Math.max(0, a['confidence'])) : 0.5;
  const evidence = Array.isArray(a['evidence']) ? a['evidence'].filter((e): e is string => typeof e === 'string' && e.trim() !== '').slice(0, 5).map((e) => short(e)) : [];
  const next = typeof a['next_step'] === 'string' && a['next_step'].trim() ? short(a['next_step'], 500) : null;
  return {
    test: step.test,
    stepId: step.stepId,
    category: category as TriageCategory,
    confidence: Math.round(confidence * 100) / 100,
    summary: short(a['summary'].trim(), 500),
    evidence,
    nextStep: next,
    source: 'model',
    rule: null,
  };
}

/** Asks the model about one failure. A model that cannot answer leaves it not classified, saying why. */
export async function triageWithModel(model: TriageModel, step: TriageStep, history: readonly TriageHistory[], environment: string | null): Promise<Triage> {
  try {
    const res = await model.complete({
      task: 'triage',
      system: TRIAGE_SYSTEM,
      messages: [{ role: 'user', content: triageInput(step, history, environment) }],
      json: { name: 'triage', schema: TRIAGE_SCHEMA },
      maxTokens: 2000,
      effort: 'low',
    });
    if (res.stop === 'refusal') return notClassified(step, 'Not classified: the triage model declined to answer.');
    if (res.stop === 'max_tokens') return notClassified(step, 'Not classified: the triage model\'s answer was cut off.');
    return readTriageAnswer(res.text, step);
  } catch (err) {
    return notClassified(step, `Not classified: the triage model could not answer (${err instanceof Error ? err.message : String(err)}).`);
  }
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
    .select(['run_id', 'step_id', 'status', 'message'])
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
    if (failed) return [{ runId: r.id, outcome: 'failed', stepId: failed.step_id, message: failed.message }];
    return mine.some((s) => s.status === 'passed') ? [{ runId: r.id, outcome: 'passed', stepId: null, message: null }] : [];
  });
}

export interface TriageOptions {
  /** The model for failures no rule fits, for the run's project; without one they stay not classified. */
  model?: (project: { id: string; slug: string }) => TriageModel | undefined;
  /** At most this many model calls for the run. Default MAX_TRIAGE_CALLS. */
  maxCalls?: number;
}

/**
 * Triages a finished run: classifies each failing test and stores the answers, then marks the run triaged. A run
 * that did not fail is only marked. Safe to call again: a test already triaged keeps its answer.
 */
export async function triageRun(db: Db, runId: string, options: TriageOptions = {}): Promise<Triage[]> {
  const run = await db.selectFrom('runs').select(['id', 'project_id', 'environment_name', 'status', 'finished_at']).where('id', '=', runId).executeTakeFirst();
  if (!run?.finished_at) return [];
  const answers: Triage[] = [];
  if (run.status === 'failed' || run.status === 'error') {
    const place = { id: run.id, projectId: run.project_id, environment: run.environment_name, finishedAt: run.finished_at };
    const max = options.maxCalls ?? MAX_TRIAGE_CALLS;
    let model: TriageModel | undefined;
    if (options.model) {
      const project = await db.selectFrom('projects').select(['id', 'slug']).where('id', '=', run.project_id).executeTakeFirst();
      model = project ? options.model(project) : undefined;
    }
    // Failures with the same step and message share one answer.
    const asked = new Map<string, Triage>();
    let calls = 0;
    for (const step of await failingSteps(db, run.id)) {
      const history = await testHistory(db, place, step.test);
      const byRule = triageByRules(step, history, run.environment_name);
      if (byRule || !model) {
        answers.push(byRule ?? notClassified(step));
        continue;
      }
      const key = `${step.stepId}\n${step.message ?? ''}`;
      const shared = asked.get(key);
      if (shared) {
        answers.push({ ...shared, test: step.test, stepId: step.stepId });
        continue;
      }
      if (calls >= max) {
        answers.push(notClassified(step, `Not classified: the run reached its limit of ${max} triage calls to the model.`));
        continue;
      }
      calls++;
      const answer = await triageWithModel(model, step, history, run.environment_name);
      asked.set(key, answer);
      answers.push(answer);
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
