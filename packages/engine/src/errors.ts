/** An expected problem during a run, reported to the user as the step's message. */
export class EngineError extends Error {
  override name = 'EngineError';
}

/** Raised when a step exceeds its timeout. */
export class StepTimeoutError extends EngineError {
  override name = 'StepTimeoutError';
}

/**
 * Thrown by adapters when a step cannot finish but has evidence to show (e.g. a screenshot of the page).
 * `failed: true` means a check inside the channel did not pass (status "failed");
 * otherwise the step could not run (status "error").
 */
export class StepError extends EngineError {
  override name = 'StepError';
  readonly evidence: import('./adapters/types.js').Evidence[];
  readonly failed: boolean;
  /** What a heal attempt found when the step's element was missing (ADR 0048). */
  readonly heal: import('./heal.js').HealResult | undefined;
  /** The visual check that did not pass (build plan 16.1b). */
  readonly visual: import('./adapters/types.js').VisualFailure | undefined;

  constructor(
    message: string,
    options: {
      evidence?: import('./adapters/types.js').Evidence[];
      failed?: boolean;
      heal?: import('./heal.js').HealResult;
      visual?: import('./adapters/types.js').VisualFailure;
    } = {},
  ) {
    super(message);
    this.evidence = options.evidence ?? [];
    this.failed = options.failed ?? false;
    this.heal = options.heal;
    this.visual = options.visual;
  }
}

/**
 * Thrown by an adapter in an orchestrated run (`AdapterContext.durable`) when a long wait should go on later
 * instead of holding this process: the engine hands the step back with `retryInMs` = `resumeInMs`, and the next call
 * continues the same attempt with `AdapterContext.waitUntil` = `waitUntil`.
 */
export class WaitAgain extends EngineError {
  override name = 'WaitAgain';

  constructor(
    readonly waitUntil: number,
    readonly resumeInMs: number,
    message = 'Still waiting',
  ) {
    super(message);
  }
}

/**
 * An error in words. A network failure's cause is added ("fetch failed: connect ECONNREFUSED 127.0.0.1:1"), so the
 * message says why the system could not be reached and triage can tell an environment problem (ADR 0048).
 */
export function errorMessage(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = causeText(e.cause);
  return cause && !e.message.includes(cause) ? `${e.message}: ${cause}` : e.message;
}

function causeText(cause: unknown): string | undefined {
  // Connecting to a name with several addresses fails with every attempt; the first says enough.
  if (cause instanceof AggregateError && cause.errors.length > 0) return causeText(cause.errors[0]);
  if (cause instanceof Error) return cause.message || (cause as { code?: string }).code || undefined;
  return undefined;
}
