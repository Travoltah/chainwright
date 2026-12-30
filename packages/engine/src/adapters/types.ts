import type { Channel, Step, Target } from '@chainwright/flow-schema';

export type EvidenceKind = 'request' | 'response' | 'transcript' | 'query' | 'message' | 'log' | 'screenshot' | 'video' | 'trace';

/** Evidence kinds whose content is base64 binary data rather than text: never masked, written as files. */
export const BINARY_EVIDENCE: ReadonlySet<EvidenceKind> = new Set(['screenshot', 'video', 'trace']);

/**
 * The content type of web and mobile action transcripts: one line per action, marked ✓ or ✗, with values typed from
 * secrets masked. They are short, so stored runs keep them inline and the run page shows them.
 */
export const ACTION_LOG_TYPE = 'text/x-action-log';

export interface Evidence {
  kind: EvidenceKind;
  label: string;
  /** Text content, or base64 for binary kinds (screenshots, videos, traces). */
  content: string;
  contentType?: string;
}

/**
 * What a web action remembers about the element it used, so a later run can find that element again after the
 * page changes (ADR 0048). Recorded only when a run asks for it (`RunOptions.fingerprints`), and kept only for
 * steps that pass. Text parts are masked like the rest of the step's result; `picture` is not (it is an image).
 */
export interface ElementFingerprint {
  /** The action's place in the step's `actions`, counting from 0. */
  action: number;
  /** The action, such as `click` or `fill`. */
  type: string;
  /** The target the action used, with every ${...} filled in. */
  target: Target;
  /** The role and accessible name Playwright gives the element, when it has a role. */
  role?: string;
  name?: string;
  /** The element's tag, lower case. */
  tag: string;
  /** Visible text, at most 200 characters. */
  text?: string;
  /** An allow-list of attributes (id, name, type, data-testid, placeholder, aria-label, title, alt, the path of href). Never value. */
  attributes: Record<string, string>;
  /** Its field labels, the legend of its fieldset and the nearest heading before it: up to three. */
  labels: string[];
  /** Its nearest containers (form, dialog, table, nav, fieldset, named sections), described with their names: up to three. */
  ancestors: string[];
  /** Its box as fractions of the viewport. */
  box?: { x: number; y: number; width: number; height: number };
  /** Its place among the page's elements of the same kind (tag, and type for inputs), counting from 0. */
  index: number;
  /** The page: URL path (no query string) and title. */
  page: { path: string; title: string };
  /** A PNG of the element, base64, shown as the "before" picture when a fix is reviewed. */
  picture?: string;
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
  /** Fingerprints of the elements the step's actions used, when `AdapterContext.fingerprints` asked for them. */
  fingerprints?: ElementFingerprint[];
  /** The step went on with a healed target (`heal: use`, ADR 0048): the first heal it used. */
  heal?: import('../heal.js').HealResult;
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
  /** Record the fingerprint of each element a web action uses (ADR 0048). */
  fingerprints?: boolean;
  /**
   * The fingerprint stored for action `action` (counting from 0) of this step, when the run can heal (ADR 0048):
   * what its element looked like the last time the step passed.
   */
  fingerprintFor?: (action: number) => Promise<ElementFingerprint | undefined>;
  /**
   * How alike in meaning the fingerprint's name is to each of `names`, from 0 to 1, when the run's healer has an
   * embedding model (build plan 12.3c); undefined otherwise, and on any error.
   */
  similarityFor?: (action: number, fingerprint: ElementFingerprint, names: readonly string[]) => Promise<number[] | undefined>;
  /** The targets a person rejected as the fix for action `action` of this step (`targetKey`), when the healer knows. */
  rejectedFor?: (action: number) => Promise<string[]>;
  /** The run option `heal`, which wins over the adapter's own setting (ADR 0048 section 4). */
  heal?: import('../heal.js').HealMode;
  /** The flow's baseline screenshots for visual checks (build plan 16.1); undefined when the run has none. */
  baselines?: StepBaselines;
  env: Record<string, unknown>;
  log(message: string): void;
}

/** A visual check that did not pass (build plan 16.1b): which screenshot, and whether it differed or had no baseline. */
export interface VisualFailure {
  name: string;
  /** The browser it was taken in, as in the baseline's key. */
  variant: string;
  outcome: 'missing' | 'changed';
  /** The share of pixels that differ; null when there was no baseline. */
  ratio: number | null;
}

/** A flow's baselines for visual checks, by screenshot name and browser (ADR 0056). */
export interface StepBaselines {
  get(name: string, variant: string): Promise<Buffer | undefined>;
  /** Present when the run writes new baselines (`cw run --update-screenshots`); answers where it wrote it. */
  put?(name: string, variant: string, png: Buffer): Promise<string>;
  /** How to make a new baseline when there is none, as a sentence; default: with cw run --update-screenshots. */
  howToApprove?: string;
  /** How to replace a baseline that differs, as the end of a sentence ("if the change is intended, ..."). */
  howToUpdate?: string;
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
