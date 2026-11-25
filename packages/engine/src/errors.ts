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

  constructor(message: string, options: { evidence?: import('./adapters/types.js').Evidence[]; failed?: boolean } = {}) {
    super(message);
    this.evidence = options.evidence ?? [];
    this.failed = options.failed ?? false;
  }
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
