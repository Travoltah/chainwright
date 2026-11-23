import type { Channel, Step } from '@chainwright/flow-schema';

export type EvidenceKind = 'request' | 'response' | 'transcript' | 'query' | 'message' | 'log' | 'screenshot';

export interface Evidence {
  kind: EvidenceKind;
  label: string;
  /** Text content, or base64 for binary kinds such as screenshots. */
  content: string;
  contentType?: string;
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
}
