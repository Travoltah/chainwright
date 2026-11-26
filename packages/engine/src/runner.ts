/**
 * Runs a flow: setup, then steps, then teardown.
 * Execution semantics are documented in docs/architecture/engine.md. Keep them in sync.
 */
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
import type { Evidence, StepOutput } from './adapters/types.js';
import { RunContext } from './context.js';
import { EngineError, errorMessage, StepError, StepTimeoutError } from './errors.js';
import { runExtract } from './extract.js';
import { Masker } from './mask.js';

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
}

export interface RunResult {
  flowId: string;
  flowName: string;
  status: RunStatus;
  startedAt: string;
  durationMs: number;
  steps: StepResult[];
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
  onEvent?: (event: RunEvent) => void;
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
  const secrets = options.secrets ?? {};
  const ctx = new RunContext(options.env ?? {}, secrets, options.data ?? {}, flow.context, options.missingSecretHint);
  const masker = new Masker(Object.values(secrets));
  const emit = options.onEvent ?? (() => undefined);
  const startedAt = new Date();
  const results: StepResult[] = [];
  let blocked = false;

  const allIds = new Set([...flow.setup, ...flow.steps, ...flow.teardown].map((s) => s.id));
  const skip = (step: Step, phase: Phase, message: string): void => {
    const skipped = baseResult(step, phase);
    skipped.message = message;
    results.push(skipped);
    emit({ type: 'step:end', result: skipped });
  };

  const runPhase = async (phase: Phase, steps: Step[], alwaysRun: boolean): Promise<void> => {
    for (const step of steps) {
      if (blocked && !alwaysRun && !step.runAlways) {
        skip(step, phase, 'Skipped because an earlier step did not pass');
        continue;
      }
      // Steps that always run (cleanup) are skipped when they need values from steps that never produced any.
      const missing = referencedStepIds(step, allIds).filter((id) => ctx.getStep(id) === undefined);
      if (missing.length > 0) {
        skip(step, phase, `Skipped because it needs values from steps that did not run: ${missing.join(', ')}`);
        continue;
      }
      emit({ type: 'step:start', phase, step });
      const result = maskResult(masker, await runStep(step, phase, ctx, adapters, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS));
      results.push(result);
      emit({ type: 'step:end', result });
      if (phase !== 'teardown' && BLOCKING.has(result.status)) blocked = true;
    }
  };

  try {
    await runPhase('setup', flow.setup, false);
    await runPhase('steps', flow.steps, false);
    await runPhase('teardown', flow.teardown, true);
  } finally {
    // Per-run state such as a browser session ends with the run, so rows and flows never share it.
    await adapters.endRun(ctx.runId);
  }

  const status: RunStatus = results.some((r) => r.status === 'failed' || r.status === 'error')
    ? 'failed'
    : results.some((r) => r.status === 'not_compiled')
      ? 'incomplete'
      : 'passed';

  const result: RunResult = {
    flowId: flow.id,
    flowName: flow.flow,
    status,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    steps: results,
  };
  emit({ type: 'run:end', result });
  return result;
}

/** Masks secrets everywhere except screenshot data, which is binary (base64) and would be corrupted. */
function maskResult(masker: Masker, result: StepResult): StepResult {
  const screenshots = new Map<number, Evidence>();
  result.evidence.forEach((e, i) => {
    if (e.kind === 'screenshot') screenshots.set(i, e);
  });
  const masked = masker.maskDeep({ ...result, evidence: result.evidence.map((e) => (e.kind === 'screenshot' ? { ...e, content: '' } : e)) });
  masked.evidence = masked.evidence.map((e, i) => {
    const shot = screenshots.get(i);
    return shot ? { ...e, content: shot.content } : e;
  });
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
): Promise<StepResult> {
  const started = Date.now();
  const finish = (r: StepResult): StepResult => ({ ...r, durationMs: Date.now() - started });

  if (!isCompiled(step)) {
    return finish({
      ...baseResult(step, phase),
      status: 'not_compiled',
      message: `This step is written in plain English only. Add the ${CHANNEL_LABELS[step.channel]} details to run it; the AI author that does this automatically is not built yet.`,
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
  for (let attempt = 1; attempt <= attempts; attempt++) {
    last = await attemptStep(step, phase, ctx, adapter, defaultTimeoutMs);
    last.attempts = attempt;
    if (last.status === 'passed') break;
    if (attempt < attempts && delayMs > 0) await sleep(delayMs);
  }
  return finish(last);
}

async function attemptStep(
  step: Step,
  phase: Phase,
  ctx: RunContext,
  adapter: NonNullable<ReturnType<AdapterRegistry['get']>>,
  defaultTimeoutMs: number,
): Promise<StepResult> {
  const result = baseResult(step, phase);

  let resolved: Step;
  try {
    const { extract, assert, ...rest } = step;
    resolved = { ...ctx.interpolate(rest), extract, assert } as Step;
  } catch (e) {
    return { ...result, status: 'error', message: `Could not fill in a value: ${errorMessage(e)}` };
  }

  const timeoutMs = stepTimeout(resolved, defaultTimeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new StepTimeoutError(`Timed out after ${timeoutMs} ms`)), timeoutMs);
  const logs: string[] = [];
  let output: StepOutput;
  try {
    output = await raceAbort(
      adapter.execute(resolved, {
        signal: controller.signal,
        timeoutMs,
        runId: ctx.runId,
        env: ctx.env,
        log: (m) => logs.push(m),
      }),
      controller.signal,
    );
  } catch (e) {
    const reason = controller.signal.aborted ? controller.signal.reason : e;
    const evidence = [...(e instanceof StepError ? e.evidence : []), ...logEvidence(logs)];
    const status = e instanceof StepError && e.failed && !controller.signal.aborted ? 'failed' : 'error';
    return { ...result, status, message: errorMessage(reason), evidence };
  } finally {
    clearTimeout(timer);
  }

  result.evidence = [...(output.evidence ?? []), ...logEvidence(logs)];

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
    expected = { ...implicitAssertions(resolved), ...ctx.interpolate(step.assert ?? {}) };
  } catch (e) {
    return { ...result, status: 'error', message: `Could not fill in an expected value: ${errorMessage(e)}` };
  }
  result.assertions = checkAssertions(expected, output.data);
  const failures = result.assertions.filter((a) => !a.pass);
  if (failures.length > 0) {
    return { ...result, status: 'failed', message: failures.map((f) => f.message).join('; ') };
  }
  return { ...result, status: 'passed' };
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

function stepTimeout(step: Step, fallback: number): number {
  if (step.timeout) return parseDuration(step.timeout);
  if (step.channel === 'sms' && step.waitFor?.timeout) return parseDuration(step.waitFor.timeout) + 5_000;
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
