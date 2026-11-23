/** An expected problem during a run, reported to the user as the step's message. */
export class EngineError extends Error {
  override name = 'EngineError';
}

/** Raised when a step exceeds its timeout. */
export class StepTimeoutError extends EngineError {
  override name = 'StepTimeoutError';
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
