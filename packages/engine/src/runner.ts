/**
 * Runs a flow: setup, then steps, then teardown.
 * Execution semantics are documented in docs/architecture/engine.md. Keep them in sync.
 */
import { randomUUID } from 'node:crypto';
import {
  CHANNEL_LABELS,
  collectPaths,
  findTemplates,
  isCompiled,
  parseExpression,
  parseDuration,
  type Channel,
  type Flow,
  type Phase,
  type Step,
} from '@chainwright/flow-schema';
import { checkAssertions, type AssertionResult } from './assert.js';
import { createDefaultAdapters, type AdapterRegistry } from './adapters/registry.js';
import { DEFAULT_SMS_WAIT, LONG_SMS_WAIT_MS } from './adapters/sms.js';
import { BINARY_EVIDENCE, type ElementFingerprint, type Evidence, type RunEnding, type StepBaselines, type StepOutput, type VisualFailure } from './adapters/types.js';
import type { Baselines } from './baselines.js';
import { RunContext } from './context.js';
import { EngineError, errorMessage, StepError, StepTimeoutError, WaitAgain } from './errors.js';
import { runExtract } from './extract.js';
import { newSeed, ValueGenerator } from './generate.js';
import { Masker } from './mask.js';
import type { Healer, HealMode, HealResult } from './heal.js';

export type StepStatus = 'passed' | 'failed' | 'error' | 'skipped' | 'not_compiled';
export type RunStatus = 'passed' | 'failed' | 'incomplete';

export interface StepResult {
  id: string;
  phase: Phase;
  channel: Channel;
  /** Plain-English label: the step's name, else its intent. */
  label?: string;
  status: StepStatus;
  attempts: number;
  durationMs: number;
  message?: string;
  assertions: AssertionResult[];
  extracted: Record<string, unknown>;
  evidence: Evidence[];
  /** Fingerprints of the elements a passed web step used, when the run asked for them (ADR 0048). */
  fingerprints?: ElementFingerprint[];
  /** What healing found when a web action's element was missing (ADR 0048): the likely element, or why none. */
  heal?: HealResult;
  /** The visual check that failed the step (build plan 16.1b): its screenshot is offered for review. */
  visual?: VisualFailure;
}

export interface RunResult {
  flowId: string;
  flowName: string;
  status: RunStatus;
  startedAt: string;
  durationMs: number;
  steps: StepResult[];
  /** Evidence that covers the whole run rather than one step: browser videos and traces (web.video, web.trace). */
  evidence?: Evidence[];
  /** The seed `${gen.*}` values came from (ADR 0047); rerun with it to get the same values. */
  seed?: string;
  /** Why the run failed before its first step, such as a pool with no free row; it then has no steps. */
  error?: string;
}

export type RunEvent =
  | { type: 'step:start'; phase: Phase; step: Step }
  | { type: 'step:end'; result: StepResult }
  | { type: 'run:end'; result: RunResult };

export interface RunOptions {
  env?: Record<string, unknown>;
  secrets?: Record<string, string>;
  data?: Record<string, unknown>;
  /** Channel adapters to use. When omitted, the default adapters are created and closed after the run. */
  adapters?: AdapterRegistry;
  /** How to provide a secret that is missing, shown in the step's message. Default: set CW_SECRET_<NAME>. */
  missingSecretHint?: (name: string) => string;
  /** Used when a step sets no timeout. Default 30 s. */
  defaultTimeoutMs?: number;
  /**
   * Cancels the run: the running setup or main step stops at once and ends in `error` with "The run was
   * cancelled during this step", the remaining setup and main steps are skipped, and teardown still runs.
   * Teardown steps are never interrupted.
   */
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  /** The seed for `${gen.*}` values (ADR 0047). Default: a new random seed, given back in the result. */
  seed?: string;
  /** The data row (1-based) this run is for, which generated values depend on. Set by the dataset runner. */
  row?: number;
  /**
   * Record the fingerprint of each element a web or mobile action uses, on steps that pass (ADR 0048). The control
   * plane sets it, to heal those steps later; `cw run` does not.
   */
  fingerprints?: boolean;
  /**
   * Finds stored fingerprints, so a web or mobile action whose element is missing can name the element it most likely moved to
   * (ADR 0048). Used only with `file`.
   */
  healer?: Healer;
  /** The flow's file, as the healer knows it. `runSuite` sets it from each entry. */
  file?: string;
  /**
   * What a web action does when its element is missing, over the environment's `web.heal` (ADR 0048): `use` tries
   * the likely element and the step passes, healed; the new target is kept for the rest of the flow run.
   */
  heal?: HealMode;
  /**
   * Baseline screenshots for visual checks (`expect: { screenshot }`, build plan 16.1, ADR 0056), found by `file` and
   * the flow's id. Used only with `file`; without them a visual check ends in error. With `put`, checks that differ
   * or have no baseline write one and pass.
   */
  baselines?: Baselines;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const BLOCKING: ReadonlySet<StepStatus> = new Set(['failed', 'error', 'not_compiled']);

export async function runFlow(flow: Flow, options: RunOptions = {}): Promise<RunResult> {
  if (options.adapters) return runWithAdapters(flow, options, options.adapters);
  // Adapters created here are closed here; callers that pass adapters close them themselves.
  const adapters = createDefaultAdapters({ secrets: options.secrets });
  try {
    return await runWithAdapters(flow, options, adapters);
  } finally {
    await adapters.close();
  }
}

async function runWithAdapters(flow: Flow, options: RunOptions, adapters: AdapterRegistry): Promise<RunResult> {
  let state = startRun(flow, { seed: options.seed ?? newSeed(), ...(options.row !== undefined ? { row: options.row } : {}) });
  const results: StepResult[] = [];
  try {
    for (;;) {
      const next = await runNextStep(flow, state, { ...options, adapters, cancelled: options.signal?.aborted === true });
      if (next === null) break;
      state = next.state;
      results.push(next.result);
    }
  } catch (e) {
    await adapters.endRun(state.runId);
    throw e;
  }
  const result = finishRun(flow, state, results);
  // Per-run state such as a browser session ends with the run, so rows and flows never share it. Its recordings
  // (video, trace) are complete only now, so they belong to the run rather than to a step.
  const evidence = await adapters.endRun(state.runId, { passed: result.status === 'passed' });
  if (evidence.length > 0) result.evidence = evidence;
  options.onEvent?.({ type: 'run:end', result });
  return result;
}

/**
 * A run in progress, between two steps (build plan slice 2.1). It is plain JSON, so a step can run in another
 * process (a Temporal activity) and hand the state to the next one.
 *
 * It never holds secret values: pass `secrets` to every `runNextStep` call. `stepValues` holds what the system
 * under test returned to earlier steps, which can include personal data; store it as carefully as results.
 */
export interface RunState {
  /** Unique per run; adapters key per-run state (such as a browser session) by it. */
  runId: string;
  flowId: string;
  startedAt: string;
  /** Position of the next step in setup, then steps, then teardown. */
  next: number;
  /** True once a setup or main step did not pass: later steps are skipped unless they always run. */
  blocked: boolean;
  /** Values saved by finished steps (output data plus extracted values), by step id. */
  stepValues: Record<string, Record<string, unknown>>;
  /**
   * Set while the step at `next` waits between retry attempts (`durableRetries`): the attempts made so far, when
   * the first began, and how the last one ended.
   */
  attempt?: {
    number: number;
    startedAt: string;
    status: StepStatus;
    /** Set while attempt `number + 1` is in the middle of a long wait (`WaitAgain`): the wait's deadline (ISO). */
    waitUntil?: string;
  };
  /** Adapters' memory for the run (`AdapterContext.memory`), by channel; for example the SMS messages already matched. */
  memory?: Record<string, Record<string, unknown>>;
  /** The seed for `${gen.*}` values (ADR 0047). Missing in states stored before generators existed. */
  seed?: string;
  /** The data row (1-based) of this flow run, or null without a dataset; generated values depend on it. */
  row?: number | null;
}

/** Options for one step. Adapters are required: the caller creates them and closes them with `endRun`. */
export interface StepRunOptions extends Omit<RunOptions, 'adapters'> {
  adapters: AdapterRegistry;
  /**
   * The run was cancelled: setup and main steps (including `runAlways` ones) are skipped as cancelled, and
   * teardown steps still run.
   */
  cancelled?: boolean;
  /**
   * Return between retry attempts instead of waiting through the retry delay in this process (orchestrated runs,
   * where the wait is a durable timer). When an attempt fails and the step has more attempts and a delay, the
   * result has `retryInMs` and a state whose `next` is unchanged; call again after that delay to run the next attempt.
   */
  durableRetries?: boolean;
}

/** One step's outcome. `retryInMs` is set when the step will be tried again (see `durableRetries`). */
export interface NextStep {
  state: RunState;
  result: StepResult;
  retryInMs?: number;
}

export const CANCELLED_MESSAGE = 'The run was cancelled during this step';

/** Every step of a flow in run order, with its phase. */
export function stepsInOrder(flow: Flow): { phase: Phase; step: Step }[] {
  return [
    ...flow.setup.map((step) => ({ phase: 'setup' as const, step })),
    ...flow.steps.map((step) => ({ phase: 'steps' as const, step })),
    ...flow.teardown.map((step) => ({ phase: 'teardown' as const, step })),
  ];
}

/**
 * The state before the first step. Pass `runId` to keep an id chosen elsewhere (for example a workflow id), and
 * the run's `seed` and the data `row` for generated values (a new seed when none is given).
 */
export function startRun(flow: Flow, options: { runId?: string; startedAt?: Date; seed?: string; row?: number | null } = {}): RunState {
  return {
    runId: options.runId ?? randomUUID(),
    flowId: flow.id,
    startedAt: (options.startedAt ?? new Date()).toISOString(),
    next: 0,
    blocked: false,
    stepValues: {},
    seed: options.seed ?? newSeed(),
    row: options.row ?? null,
  };
}

/**
 * Runs (or skips) the next step and returns its masked result with the new state, or null when every step has
 * run. The input state is not changed. Emits step:start and step:end through `onEvent`, as runFlow does.
 */
export async function runNextStep(flow: Flow, state: RunState, options: StepRunOptions): Promise<NextStep | null> {
  const planned = stepsInOrder(flow)[state.next];
  if (!planned) return null;
  if (state.flowId !== flow.id) {
    throw new EngineError(`This run state belongs to flow "${state.flowId}", not "${flow.id}".`);
  }
  const { phase } = planned;
  const step = withCopiedRequest(planned.step, flow);
  const emit = options.onEvent ?? (() => undefined);
  const secrets = options.secrets ?? {};
  const generator = state.seed !== undefined ? new ValueGenerator({ seed: state.seed, flowId: flow.id, row: state.row ?? null }) : undefined;
  const ctx = new RunContext(
    options.env ?? {},
    secrets,
    options.data ?? {},
    flow.context,
    options.missingSecretHint,
    { runId: state.runId, stepValues: state.stepValues },
    generator,
  );
  const { attempt: waiting, ...settled } = state;
  const after = (result: StepResult, block = false): NextStep => {
    emit({ type: 'step:end', result });
    return {
      result,
      state: {
        ...settled,
        next: state.next + 1,
        blocked: state.blocked || block || (phase !== 'teardown' && BLOCKING.has(result.status)),
        stepValues: ctx.savedValues(),
      },
    };
  };
  const skip = (message: string, block = false): NextStep => after({ ...baseResult(step, phase), message }, block);

  // Cancelled while waiting to try the step again: it ends with the attempts it made.
  if (waiting && options.cancelled && phase !== 'teardown') {
    return after(
      {
        ...baseResult(step, phase),
        status: 'error',
        attempts: waiting.number,
        durationMs: Math.max(0, Date.now() - Date.parse(waiting.startedAt)),
        message: CANCELLED_MESSAGE,
      },
      true,
    );
  }
  if (options.cancelled && phase !== 'teardown') {
    return skip('Skipped because the run was cancelled', true);
  }
  if (state.blocked && phase !== 'teardown' && !step.runAlways) {
    return skip('Skipped because an earlier step did not pass');
  }
  // Steps that always run (cleanup) are skipped when they need values from steps that never produced any.
  const allIds = new Set(stepsInOrder(flow).map((s) => s.step.id));
  const missing = referencedStepIds(step, allIds).filter((id) => ctx.getStep(id) === undefined);
  if (missing.length > 0) {
    return skip(`Skipped because it needs values from steps that did not run: ${missing.join(', ')}`);
  }
  if (!waiting) emit({ type: 'step:start', phase, step });
  const masker = new Masker(Object.values(secrets));
  const firstStarted = waiting ? Date.parse(waiting.startedAt) : Date.now();
  // Aborting stops setup and main steps; cleanup is never interrupted (it has its own timeout).
  const signal = phase === 'teardown' ? undefined : options.signal;
  const memory: Record<string, Record<string, unknown>> = structuredClone(state.memory ?? {});
  const outcome = await runStep(step, phase, ctx, options.adapters, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, signal, {
    previous: waiting?.number ?? 0,
    startedAt: firstStarted,
    runStartedAt: Date.parse(state.startedAt),
    durable: options.durableRetries === true,
    fingerprints: options.fingerprints === true,
    ...(options.healer && options.file !== undefined ? { healer: options.healer, file: options.file } : {}),
    ...(options.heal ? { heal: options.heal } : {}),
    ...(options.baselines && options.file !== undefined ? { baselines: stepBaselines(options.baselines, options.file, flow.id) } : {}),
    memory,
    ...(waiting?.waitUntil && !options.cancelled ? { waitUntil: Date.parse(waiting.waitUntil) } : {}),
  });
  const result = maskResult(masker, outcome.result);
  const remembered = Object.keys(memory).length > 0 ? { memory } : {};
  if (outcome.retryInMs !== undefined) {
    const attempt = {
      number: result.attempts,
      startedAt: new Date(firstStarted).toISOString(),
      status: result.status,
      ...(outcome.waitUntil !== undefined ? { waitUntil: new Date(outcome.waitUntil).toISOString() } : {}),
    };
    return { result, retryInMs: outcome.retryInMs, state: { ...state, ...remembered, attempt } };
  }
  const next = after(result, signal?.aborted === true);
  return { ...next, state: { ...next.state, ...remembered } };
}

/** The run's result from its step results: failed if any step failed or errored, else incomplete or passed. */
export function finishRun(flow: Flow, state: RunState, steps: StepResult[], finishedAt: Date = new Date()): RunResult {
  const status: RunStatus = steps.some((r) => r.status === 'failed' || r.status === 'error')
    ? 'failed'
    : steps.some((r) => r.status === 'not_compiled')
      ? 'incomplete'
      : 'passed';
  return {
    flowId: flow.id,
    flowName: flow.flow,
    status,
    startedAt: state.startedAt,
    durationMs: finishedAt.getTime() - new Date(state.startedAt).getTime(),
    steps,
    ...(state.seed !== undefined ? { seed: state.seed } : {}),
  };
}

/** Ends per-run adapter state (such as the browser session) after the last step, returning run evidence kept. */
export async function endRun(state: RunState, adapters: AdapterRegistry, ending?: RunEnding): Promise<Evidence[]> {
  return adapters.endRun(state.runId, ending);
}

/** Masks secrets everywhere except binary data (base64 screenshots and element pictures), which masking would corrupt. */
function maskResult(masker: Masker, result: StepResult): StepResult {
  const screenshots = new Map<number, Evidence>();
  result.evidence.forEach((e, i) => {
    if (BINARY_EVIDENCE.has(e.kind)) screenshots.set(i, e);
  });
  const masked = masker.maskDeep({
    ...result,
    evidence: result.evidence.map((e) => (BINARY_EVIDENCE.has(e.kind) ? { ...e, content: '' } : e)),
    ...(result.fingerprints ? { fingerprints: result.fingerprints.map(({ picture: _, ...f }) => f) } : {}),
  });
  masked.evidence = masked.evidence.map((e, i) => {
    const shot = screenshots.get(i);
    return shot ? { ...e, content: shot.content } : e;
  });
  if (masked.fingerprints && result.fingerprints) {
    masked.fingerprints = masked.fingerprints.map((f, i) => {
      const picture = result.fingerprints?.[i]?.picture;
      return picture ? { ...f, picture } : f;
    });
  }
  return masked;
}

function baseResult(step: Step, phase: Phase): StepResult {
  return {
    id: step.id,
    phase,
    channel: step.channel,
    label: (step.name ?? step.intent)?.replace(/\s+/g, ' ').trim(),
    status: 'skipped',
    attempts: 0,
    durationMs: 0,
    assertions: [],
    extracted: {},
    evidence: [],
  };
}

async function runStep(
  step: Step,
  phase: Phase,
  ctx: RunContext,
  adapters: AdapterRegistry,
  defaultTimeoutMs: number,
  signal: AbortSignal | undefined,
  progress: {
    previous: number;
    startedAt: number;
    runStartedAt: number;
    durable: boolean;
    fingerprints: boolean;
    healer?: Healer;
    file?: string;
    heal?: HealMode;
    baselines?: StepBaselines;
    memory: Record<string, Record<string, unknown>>;
    /** Continue attempt `previous + 1`'s long wait, which ends at this time. */
    waitUntil?: number;
  },
): Promise<{ result: StepResult; retryInMs?: number; waitUntil?: number }> {
  const finish = (r: StepResult): { result: StepResult } => ({ result: { ...r, durationMs: Date.now() - progress.startedAt } });

  if (!isCompiled(step)) {
    return finish({
      ...baseResult(step, phase),
      status: 'not_compiled',
      message: `This step is written in plain English only. Add the ${CHANNEL_LABELS[step.channel]} details to run it, or have the AI Author write them: cw author, or "Ask the Author to write the steps" in the studio's plain-English editor.`,
    });
  }
  const adapter = adapters.get(step.channel);
  if (!adapter) {
    return finish({
      ...baseResult(step, phase),
      status: 'error',
      message: `No runner is available for the ${CHANNEL_LABELS[step.channel]} channel in this build yet.`,
    });
  }

  const attempts = step.retry?.attempts ?? 1;
  const delayMs = step.retry?.delay ? parseDuration(step.retry.delay) : 0;
  let last: StepResult = baseResult(step, phase);
  const memory = (progress.memory[step.channel] ??= {});
  for (let attempt = progress.previous + 1; attempt <= attempts; attempt++) {
    const continuing = attempt === progress.previous + 1 ? progress.waitUntil : undefined;
    const tried = await attemptStep(step, phase, ctx, adapter, defaultTimeoutMs, signal, {
      runStartedAt: progress.runStartedAt,
      durable: progress.durable,
      fingerprints: progress.fingerprints,
      ...(progress.healer && progress.file !== undefined ? lookupFor(progress.healer, progress.file, step.id) : {}),
      ...(progress.heal ? { heal: progress.heal } : {}),
      ...(progress.baselines ? { baselines: progress.baselines } : {}),
      memory,
      ...(continuing !== undefined ? { waitUntil: continuing } : {}),
    });
    const { waitAgain, ...result } = tried;
    last = result;
    if (waitAgain && !signal?.aborted) {
      // The attempt goes on later: it has not ended, so it is not counted yet.
      if (Object.keys(memory).length === 0) delete progress.memory[step.channel];
      return { ...finish({ ...last, attempts: attempt - 1 }), retryInMs: waitAgain.resumeInMs, waitUntil: waitAgain.waitUntil };
    }
    last.attempts = attempt;
    if (last.status === 'passed' || signal?.aborted) break;
    if (attempt < attempts && delayMs > 0) {
      // Orchestrated runs wait in a durable timer, not in this process.
      if (progress.durable) return { ...finish(last), retryInMs: delayMs };
      await sleep(delayMs, signal);
      // Cancelled while waiting to try again: the step ends with the attempts it made.
      if (signal?.aborted) return finish({ ...last, status: 'error', message: CANCELLED_MESSAGE });
    }
  }
  if (Object.keys(memory).length === 0) delete progress.memory[step.channel];
  return finish(last);
}

async function attemptStep(
  step: Step,
  phase: Phase,
  ctx: RunContext,
  adapter: NonNullable<ReturnType<AdapterRegistry['get']>>,
  defaultTimeoutMs: number,
  signal: AbortSignal | undefined,
  run: {
    runStartedAt: number;
    durable: boolean;
    fingerprints: boolean;
    fingerprintFor?: (action: number) => Promise<ElementFingerprint | undefined>;
    similarityFor?: (action: number, fingerprint: ElementFingerprint, names: readonly string[]) => Promise<number[] | undefined>;
    rejectedFor?: (action: number) => Promise<string[]>;
    heal?: HealMode;
    baselines?: StepBaselines;
    memory: Record<string, unknown>;
    waitUntil?: number;
  },
): Promise<StepResult & { waitAgain?: WaitAgain }> {
  const result = baseResult(step, phase);

  let resolved: Step;
  try {
    const { extract, assert, ...rest } = step;
    // Generated values depend on where they are written: the step and the field (ADR 0047).
    resolved = { ...ctx.interpolate(rest, `step:${step.id}`), extract, assert } as Step;
  } catch (e) {
    return { ...result, status: 'error', message: `Could not fill in a value: ${errorMessage(e)}` };
  }

  const timeoutMs = stepTimeout(resolved, defaultTimeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new StepTimeoutError(`Timed out after ${timeoutMs} ms`)), timeoutMs);
  const cancel = (): void => controller.abort(new EngineError(CANCELLED_MESSAGE));
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const logs: string[] = [];
  let output: StepOutput;
  try {
    output = await raceAbort(
      adapter.execute(resolved, {
        signal: controller.signal,
        timeoutMs,
        runId: ctx.runId,
        runStartedAt: run.runStartedAt,
        memory: run.memory,
        durable: run.durable,
        ...(run.fingerprints ? { fingerprints: true } : {}),
        ...(run.fingerprintFor ? { fingerprintFor: run.fingerprintFor } : {}),
        ...(run.similarityFor ? { similarityFor: run.similarityFor } : {}),
        ...(run.rejectedFor ? { rejectedFor: run.rejectedFor } : {}),
        ...(run.heal ? { heal: run.heal } : {}),
        ...(run.baselines ? { baselines: run.baselines } : {}),
        ...(run.waitUntil !== undefined ? { waitUntil: run.waitUntil } : {}),
        env: ctx.env,
        log: (m) => logs.push(m),
      }),
      controller.signal,
    );
  } catch (e) {
    if (e instanceof WaitAgain && !controller.signal.aborted) {
      return { ...result, status: 'failed', message: `${e.message} (until ${new Date(e.waitUntil).toISOString()})`, evidence: logEvidence(logs), waitAgain: e };
    }
    const reason = controller.signal.aborted ? controller.signal.reason : e;
    const evidence = [...(e instanceof StepError ? e.evidence : []), ...logEvidence(logs)];
    const status = e instanceof StepError && e.failed && !controller.signal.aborted ? 'failed' : 'error';
    const heal = e instanceof StepError && e.heal && !controller.signal.aborted ? { heal: e.heal } : {};
    const visual = e instanceof StepError && e.visual && !controller.signal.aborted ? { visual: e.visual } : {};
    return { ...result, status, message: errorMessage(reason), evidence, ...heal, ...visual };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }

  result.evidence = [...(output.evidence ?? []), ...logEvidence(logs)];
  // A step that went on with a healed target says so whatever its checks find (ADR 0048).
  if (output.heal) result.heal = output.heal;

  for (const [name, spec] of Object.entries(step.extract ?? {})) {
    try {
      result.extracted[name] = runExtract(spec, output);
    } catch (e) {
      ctx.setStep(step.id, { ...output.data, ...result.extracted });
      return { ...result, status: 'failed', message: `Could not save "${name}": ${errorMessage(e)}` };
    }
  }
  ctx.setStep(step.id, { ...output.data, ...result.extracted });

  let expected: Record<string, unknown>;
  try {
    expected = { ...implicitAssertions(resolved), ...ctx.interpolate(step.assert ?? {}, `step:${step.id}.assert`) };
  } catch (e) {
    return { ...result, status: 'error', message: `Could not fill in an expected value: ${errorMessage(e)}` };
  }
  result.assertions = checkAssertions(expected, output.data);
  const failures = result.assertions.filter((a) => !a.pass);
  if (failures.length > 0) {
    return { ...result, status: 'failed', message: failures.map((f) => f.message).join('; ') };
  }
  // Only a passing step's elements are known to be the right ones, so only they are remembered (ADR 0048).
  return { ...result, status: 'passed', ...(output.fingerprints?.length ? { fingerprints: output.fingerprints } : {}) };
}

/** The run's baselines for one flow, as a step sees them. */
function stepBaselines(baselines: Baselines, file: string, flowId: string): StepBaselines {
  const put = baselines.put?.bind(baselines);
  return {
    get: (name, variant) => baselines.get({ file, flowId, name, variant }),
    ...(baselines.howToApprove ? { howToApprove: baselines.howToApprove } : {}),
    ...(baselines.howToUpdate ? { howToUpdate: baselines.howToUpdate } : {}),
    ...(put ? { put: (name: string, variant: string, png: Buffer) => put({ file, flowId, name, variant }, png) } : {}),
  };
}

/** A step's fingerprint and meaning lookups. A healer that fails gives nothing: healing never changes how a step ends. */
function lookupFor(
  healer: Healer,
  file: string,
  stepId: string,
): {
  fingerprintFor: (action: number) => Promise<ElementFingerprint | undefined>;
  similarityFor?: (action: number, fingerprint: ElementFingerprint, names: readonly string[]) => Promise<number[] | undefined>;
  rejectedFor?: (action: number) => Promise<string[]>;
} {
  const similar = healer.similarity?.bind(healer);
  const rejected = healer.rejected?.bind(healer);
  return {
    fingerprintFor: (action) => healer.fingerprint({ file, stepId, action }).catch(() => undefined),
    ...(rejected ? { rejectedFor: (action: number) => rejected({ file, stepId, action }).catch(() => []) } : {}),
    ...(similar ? { similarityFor: (action, fingerprint, names) => similar({ file, stepId, action }, fingerprint, names).catch(() => undefined) } : {}),
  };
}

/** Ids of flow steps whose values this step reads through ${...} (extract patterns excluded). */
function referencedStepIds(step: Step, stepIds: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, key?: string): void => {
    if (key === 'extract') return;
    if (typeof value === 'string') {
      if (!value.includes('${')) return;
      try {
        for (const t of findTemplates(value)) {
          for (const segments of collectPaths(parseExpression(t.source))) {
            const root = String(segments[0]);
            if (stepIds.has(root) && root !== step.id) found.add(root);
          }
        }
      } catch {
        // Bad expressions are reported when the step runs.
      }
    } else if (Array.isArray(value)) {
      value.forEach((v) => visit(v));
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(step);
  return [...found];
}

/** Channel fields that are really checks, such as ussd expect.finalScreen. */
function implicitAssertions(step: Step): Record<string, unknown> {
  if (step.channel === 'ussd' && step.expect?.finalScreen) return { finalScreen: step.expect.finalScreen };
  return {};
}

/**
 * The longest a step can take, in milliseconds, before the engine gives up on it: every attempt's timeout plus
 * the delays between attempts. Orchestrators add a margin to this for their own timeouts.
 */
export function stepTimeBudget(step: Step, defaultTimeoutMs = DEFAULT_TIMEOUT_MS, options: { durableRetries?: boolean } = {}): number {
  const delayMs = step.retry?.delay ? parseDuration(step.retry.delay) : 0;
  // With durable retries, a step whose retries have a delay runs one attempt per call.
  const attempts = options.durableRetries && delayMs > 0 ? 1 : (step.retry?.attempts ?? 1);
  let perAttempt = defaultTimeoutMs;
  try {
    perAttempt = stepTimeout(step, defaultTimeoutMs);
    // In orchestrated runs a long SMS wait is handed back after a short check (WaitAgain), so one call waits at most
    // LONG_SMS_WAIT_MS before it ends or hands back.
    if (options.durableRetries && step.channel === 'sms' && !step.timeout) {
      perAttempt = Math.min(parseDuration(step.waitFor?.timeout ?? DEFAULT_SMS_WAIT), LONG_SMS_WAIT_MS) + 5_000;
    }
  } catch {
    // A timeout written with ${...} is only known when the step runs; use the default.
  }
  return attempts * perAttempt + (attempts - 1) * delayMs;
}

/**
 * A load test that copies an API step's request (`request: { from: <step id> }`, ADR 0063) gets that request as
 * written, before values are filled in, so its `${...}` values are read when the load test runs.
 */
function withCopiedRequest(step: Step, flow: Flow): Step {
  if (step.channel !== 'perf' || !step.request || !('from' in step.request)) return step;
  const from = step.request.from;
  const source = stepsInOrder(flow).find((s) => s.step.id === from)?.step;
  return source?.channel === 'api' && source.request ? { ...step, request: source.request } : step;
}

/** A load test's own length, plus a minute for k6 to start and finish. */
const PERF_MARGIN_MS = 60_000;

function stepTimeout(step: Step, fallback: number): number {
  if (step.timeout) return parseDuration(step.timeout);
  if (step.channel === 'perf' && step.profile) {
    return parseDuration(step.profile.duration) + (step.profile.rampUp ? parseDuration(step.profile.rampUp) : 0) + PERF_MARGIN_MS;
  }
  // An SMS step waits for its message, then has 5 seconds more to report what it found.
  if (step.channel === 'sms') return parseDuration(step.waitFor?.timeout ?? DEFAULT_SMS_WAIT) + 5_000;
  return fallback;
}

function logEvidence(logs: string[]): Evidence[] {
  return logs.length ? [{ kind: 'log', label: 'Adapter log', content: logs.join('\n') }] : [];
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new EngineError('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Waits, or stops early when the signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal?.aborted) return r();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      r();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
