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

  constructor(
    message: string,
    options: { evidence?: import('./adapters/types.js').Evidence[]; failed?: boolean; heal?: import('./heal.js').HealResult } = {},
  ) {
    super(message);
    this.evidence = options.evidence ?? [];
    this.failed = options.failed ?? false;
    this.heal = options.heal;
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

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
