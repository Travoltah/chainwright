import type { Channel, Step } from '@chainwright/flow-schema';

export type EvidenceKind = 'request' | 'response' | 'transcript' | 'query' | 'message' | 'log' | 'screenshot' | 'video' | 'trace';

/** Evidence kinds whose content is base64 binary data rather than text: never masked, written as files. */
export const BINARY_EVIDENCE: ReadonlySet<EvidenceKind> = new Set(['screenshot', 'video', 'trace']);

export interface Evidence {
  kind: EvidenceKind;
  label: string;
  /** Text content, or base64 for binary kinds (screenshots, videos, traces). */
  content: string;
  contentType?: string;
}

/** How a run ended, for adapters that keep run evidence only when a run did not pass. */
export interface RunEnding {
  passed: boolean;
}

/** What a channel adapter returns for one step. */
export interface StepOutput {
  /** Structured output that extract and assert paths read, e.g. { status, body } for HTTP. */
  data: Record<string, unknown>;
  /** Raw text used by regex extraction, e.g. the response body or the last USSD screen. */
  text?: string;
  evidence?: Evidence[];
}

export interface AdapterContext {
  /** Aborted when the step times out. Adapters must stop work when it fires. */
  signal: AbortSignal;
  /** Time budget for this attempt, for adapters that can enforce it remotely (e.g. a database statement timeout). */
  timeoutMs: number;
  /** Identifies the flow run (one per runFlow call, so one per data row). Adapters keep per-run state, such as a browser session, under it. */
  runId: string;
  /**
   * When the run began (milliseconds since 1970; for a dataset, when this row's run began). It stays the same across
   * steps, retries and orchestrator activities, so adapters can ignore what happened before the run, such as SMS
   * sent by an earlier run.
   */
  runStartedAt?: number;
  /**
   * This adapter's memory for the run: a JSON object kept in the run's state, so it carries across steps and, in
   * orchestrated runs, across activities and workers. Change it in place; only plain JSON values survive.
   */
  memory?: Record<string, unknown>;
  /**
   * True in orchestrated runs: an adapter that waits a long time may throw `WaitAgain` to continue later in a
   * durable timer instead of holding the worker.
   */
  durable?: boolean;
  /** Set when this call continues a wait handed back with `WaitAgain`: the deadline it gave (milliseconds). */
  waitUntil?: number;
  env: Record<string, unknown>;
  log(message: string): void;
}

/**
 * Drives one channel. Adapters receive the step with every ${...} already filled in.
 * They throw for problems that stop the step (connection refused, timeout) and
 * return output for everything else; checks are done by the engine, not the adapter.
 */
export interface ChannelAdapter {
  readonly channel: Channel;
  execute(step: Step, ctx: AdapterContext): Promise<StepOutput>;
  /**
   * Releases state kept for one run (e.g. closes its browser session). Called after the run's teardown. May return
   * evidence that covers the whole run, such as a browser video or trace, which is only complete once the run ends.
   */
  endRun?(runId: string, ending?: RunEnding): Promise<Evidence[] | void>;
  /** Releases connections and other resources. Called once when the adapter is no longer needed. */
  close?(): Promise<void>;
}
