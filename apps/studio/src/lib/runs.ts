/**
 * The run viewer (build plan slice 4.4): runs and their steps as the API returns them, the live events of a run,
 * and what the studio shows for each.
 */
import { requestName, type GitProvider } from './git-hosts.ts';

export const RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'incomplete', 'cancelled', 'error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export type StepStatus = 'passed' | 'failed' | 'error' | 'skipped' | 'not_compiled' | 'running';
export type Phase = 'setup' | 'steps' | 'teardown';

export interface Assertion {
  path: string;
  expected: unknown;
  actual: unknown;
  pass: boolean;
  message: string;
}

export interface Evidence {
  kind: 'request' | 'response' | 'transcript' | 'query' | 'message' | 'log' | 'screenshot' | 'video' | 'trace';
  label: string;
  content: string;
  contentType?: string;
  omitted?: string;
  artifact?: { key: string; bytes: number };
  download?: { url: string; expiresAt: string } | null;
}

export interface RunStep {
  position: number;
  file: string | null;
  flowId: string;
  row: number | null;
  rowLabel: string | null;
  phase: Phase;
  stepId: string;
  label: string | null;
  channel: string;
  status: StepStatus;
  attempts: number;
  startedAt: string | null;
  durationMs: number;
  message: string | null;
  assertions: Assertion[];
  extracted: Record<string, unknown>;
  evidence: Evidence[];
  /** What healing found or used when a web or mobile element was missing (ADR 0048); null or missing when it did not look. */
  heal?: StepHeal | null;
  /** The visual check that failed the step (ADR 0057); null or missing otherwise. */
  visual?: StepVisual | null;
}

/** A visual check that failed: which screenshot, in which browser, and whether it had no baseline or changed. */
export interface StepVisual {
  name: string;
  variant: string;
  outcome: 'missing' | 'changed';
  ratio: number | null;
}

/** A web target as the API returns it: a CSS string or one of the people-style forms. */
export type WebTarget = string | Record<string, unknown>;

export interface StepHeal {
  action: number;
  from: WebTarget;
  candidate?: { target: WebTarget; description: string; score: number; evidence: string[] };
  best: { description: string; score: number }[];
  reason?: string;
  /** heal: use. The step went on with the candidate. */
  used?: boolean;
  /** heal: use. An earlier step of the flow run found it. */
  carried?: boolean;
}

/** What a run does when a web or mobile element is missing (ADR 0048). */
export const HEAL_MODES = ['off', 'suggest', 'use'] as const;
export type HealMode = (typeof HEAL_MODES)[number];

export interface RunSummary {
  steps?: { total: number; passed: number; failed: number; error: number; skipped: number; notCompiled: number; healed?: number };
  flows?: { file: string; flowId: string; flowName: string; status: string; durationMs: number }[];
  problems?: { file: string; message: string }[];
  notRun?: { file: string; reason?: string }[];
  durationMs?: number;
}

export interface Run {
  id: string;
  project: { id: string; slug: string };
  environment: string | null;
  status: RunStatus;
  selection: {
    paths?: string[] | null;
    tags?: string[] | null;
    excludeTags?: string[] | null;
    row?: number | null;
    failFast?: boolean | null;
    parallelFlows?: number | null;
    /** The seed of the run's generated values (ADR 0047); runs from before 11.2 have none. */
    seed?: string | null;
    /** The run option heal (ADR 0048), when the run was started with one. */
    heal?: HealMode | null;
  };
  trigger: string;
  scheduleId: string | null;
  /** The pull request a pull request check ran for (ADR 0032); missing or null for other runs. */
  pullRequest?: PullRequestRun | null;
  createdBy: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  summary: RunSummary | null;
}

/** The pull request a run checked, and its commit. */
export interface PullRequestRun {
  /** github, gitlab or bitbucket; missing from APIs before slice 24.2c, which only knew GitHub. */
  provider?: GitProvider;
  repository: string;
  number: number;
  title: string;
  url: string;
  commit: string;
  author: string | null;
}

/** Who or what started a run, in a few words: a schedule, a pull request, or the person or token (and whether through MCP). */
export function startedBy(run: Pick<Run, 'trigger' | 'createdBy' | 'pullRequest'>): string {
  if (run.trigger === 'schedule') return 'A schedule';
  if (run.trigger === 'pull_request' && run.pullRequest) {
    const name = requestName(run.pullRequest.number, run.pullRequest.provider);
    return `${name[0]?.toUpperCase()}${name.slice(1)}${run.pullRequest.author ? ` by ${run.pullRequest.author}` : ''}`;
  }
  if (run.trigger === 'pull_request') return 'A pull request';
  const who = run.createdBy.replace(/^user:/, '');
  // Started by an AI assistant through the MCP server (ADR 0046), with this token or sign-in.
  if (run.trigger === 'mcp') return `${who} through an AI assistant (MCP)`;
  return who;
}

/** The browser videos and Playwright traces of one flow run or data row (ADR 0038). */
export interface Recording {
  file: string | null;
  flowId: string;
  row: number | null;
  rowLabel: string | null;
  evidence: Evidence[];
}

export interface RunDetail extends Run {
  steps: RunStep[];
  /** Browser videos and traces (ADR 0038); missing from older APIs. */
  recordings?: Recording[];
  /** Jira issues filed for the run's failing tests (ADR 0033); missing from older APIs. */
  defects?: RunDefect[];
  /** What each failing test's failure most likely is (ADR 0048); null until triaged, missing from older APIs. */
  triage?: TriageView[] | null;
}

/** One failing test's Jira issue, as GET /v1/runs/:id lists it. */
export interface RunDefect {
  test: string;
  state: 'filing' | 'filed' | 'failed';
  issueKey: string | null;
  url: string | null;
  commented: boolean;
  error: string | null;
}

/** What happened to one failing test's Jira issue, in a few words. */
export function defectText(d: RunDefect): string {
  if (d.state === 'filed') return d.commented ? `Added to the open issue ${d.issueKey} for ${d.test}` : `Filed as ${d.issueKey} for ${d.test}`;
  if (d.state === 'failed') return `Not filed for ${d.test}: ${d.error ?? 'Jira refused it.'}`;
  return `Filing ${d.test} in Jira${d.error ? `; Jira is being tried again (${d.error})` : '…'}`;
}

export const isFinished = (status: RunStatus): boolean => !['queued', 'running'].includes(status);

const RUN_LABELS: Record<RunStatus, [string, 'good' | 'warn' | 'bad' | 'muted' | 'accent']> = {
  queued: ['Waiting to start', 'muted'],
  running: ['Running', 'accent'],
  passed: ['Passed', 'good'],
  failed: ['Failed', 'bad'],
  incomplete: ['Incomplete', 'warn'],
  cancelled: ['Cancelled', 'muted'],
  error: ['Could not finish', 'bad'],
};
export const runStatus = (s: RunStatus): { label: string; tone: string } => ({ label: RUN_LABELS[s]?.[0] ?? s, tone: RUN_LABELS[s]?.[1] ?? 'muted' });

const STEP_LABELS: Record<StepStatus, [string, string, string]> = {
  passed: ['Passed', 'good', '✓'],
  failed: ['Failed', 'bad', '✗'],
  error: ['Error', 'bad', '!'],
  skipped: ['Skipped', 'muted', '–'],
  not_compiled: ['Not written yet', 'warn', '…'],
  running: ['Running', 'accent', '●'],
};
export const stepStatus = (s: StepStatus): { label: string; tone: string; symbol: string } => {
  const [label, tone, symbol] = STEP_LABELS[s] ?? [s, 'muted', '?'];
  return { label, tone, symbol };
};

/** "350 ms", "4.2 s", "2 min 05 s", "1 h 03 min". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(Math.round(s - m * 60)).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** The heading of a run: the flow's name for a run of one test, else what it covered. */
export function runTitle(run: Run): string {
  if (run.summary?.flows?.length === 1 && run.summary.flows[0]?.flowName) return run.summary.flows[0].flowName;
  const what = describeSelection(run.selection);
  return `Run of ${what}`;
}

/** What a run covers, in words: "payments/cash-out.flow.yaml", "3 files", "tags smoke", "all tests". */
export function describeSelection(sel: Run['selection']): string {
  const parts: string[] = [];
  if (sel.paths && sel.paths.length === 1) parts.push(sel.paths[0] as string);
  else if (sel.paths && sel.paths.length > 1) parts.push(`${sel.paths.length} files`);
  if (sel.tags && sel.tags.length > 0) parts.push(`tags ${sel.tags.join(' and ')}`);
  if (sel.excludeTags && sel.excludeTags.length > 0) parts.push(`not ${sel.excludeTags.join(', ')}`);
  if (typeof sel.row === 'number') parts.push(`row ${sel.row}`);
  return parts.length > 0 ? parts.join(', ') : 'all tests';
}

export interface RowGroup {
  row: number | null;
  rowLabel: string | null;
  steps: RunStep[];
}

export interface FlowGroup {
  key: string;
  file: string | null;
  flowId: string;
  rows: RowGroup[];
}

/** Steps grouped by flow, then by data row, in the order they ran. */
export function groupSteps(steps: RunStep[]): FlowGroup[] {
  const flows: FlowGroup[] = [];
  for (const step of [...steps].sort((a, b) => a.position - b.position)) {
    const key = `${step.file ?? ''}#${step.flowId}`;
    let flow = flows.find((f) => f.key === key);
    if (!flow) {
      flow = { key, file: step.file, flowId: step.flowId, rows: [] };
      flows.push(flow);
    }
    let row = flow.rows.find((r) => r.row === step.row);
    if (!row) {
      row = { row: step.row, rowLabel: step.rowLabel, steps: [] };
      flow.rows.push(row);
    }
    row.steps.push(step);
  }
  return flows;
}

/** One event from GET /v1/runs/:runId/events. */
export type RunEvent =
  | { type: 'run:queued' | 'run:started'; data: { status: RunStatus } }
  | { type: 'step:start'; data: Omit<RunStep, 'status' | 'attempts' | 'durationMs' | 'message' | 'assertions' | 'extracted' | 'evidence' | 'startedAt'> }
  | { type: 'step:end'; data: Omit<RunStep, 'evidence' | 'startedAt'> }
  | { type: 'run:finished'; data: { status: RunStatus; finishedAt: string; message: string | null; summary: RunSummary | null } };

/**
 * The run with one live event applied. A step that started shows as running; when it ends its result replaces
 * it. Evidence is not in events: it arrives when the run is read again.
 */
export function applyEvent(run: RunDetail, event: RunEvent): RunDetail {
  switch (event.type) {
    case 'run:queued':
    case 'run:started':
      return isFinished(run.status) ? run : { ...run, status: event.data.status };
    case 'run:finished':
      return { ...run, status: event.data.status, finishedAt: event.data.finishedAt, message: event.data.message, summary: event.data.summary };
    case 'step:start':
    case 'step:end': {
      const existing = run.steps.find((s) => s.position === event.data.position);
      if (event.type === 'step:start' && existing) return run;
      const base: RunStep = existing ?? { ...event.data, status: 'running', attempts: 0, durationMs: 0, message: null, assertions: [], extracted: {}, evidence: [], startedAt: null };
      const next: RunStep = event.type === 'step:end' ? { ...base, ...event.data } : base;
      const steps = existing ? run.steps.map((s) => (s.position === next.position ? next : s)) : [...run.steps, next];
      return { ...run, status: run.status === 'queued' ? 'running' : run.status, steps };
    }
  }
}

/**
 * Fresh data from the API merged with what live events already showed. The API's steps win (they carry evidence),
 * except a step the API has not stored yet; a finished status is never undone by older data.
 */
export function mergeRun(server: RunDetail, live: RunDetail): RunDetail {
  if (server.id !== live.id) return server;
  const known = new Set(server.steps.map((s) => s.position));
  const steps = [...server.steps, ...live.steps.filter((s) => !known.has(s.position))].sort((a, b) => a.position - b.position);
  const keepLive = isFinished(live.status) && !isFinished(server.status);
  return keepLive ? { ...server, status: live.status, finishedAt: live.finishedAt, message: live.message, summary: live.summary, steps } : { ...server, steps };
}

/** Counts for the summary: from the finished summary, else from the steps so far. */
export function stepCounts(run: RunDetail): { total: number; passed: number; failed: number; skipped: number; running: number; healed: number } {
  const steps = run.steps;
  return {
    total: run.summary?.steps?.total ?? steps.length,
    passed: steps.filter((s) => s.status === 'passed').length,
    failed: steps.filter((s) => s.status === 'failed' || s.status === 'error').length,
    skipped: steps.filter((s) => s.status === 'skipped' || s.status === 'not_compiled').length,
    running: steps.filter((s) => s.status === 'running').length,
    healed: steps.filter((s) => s.status === 'passed' && s.heal?.used).length,
  };
}

/** The step to show first: the first failure, else the running step, else the last one. */
export function firstToShow(run: RunDetail): number | null {
  const steps = [...run.steps].sort((a, b) => a.position - b.position);
  return (steps.find((s) => s.status === 'failed' || s.status === 'error') ?? steps.find((s) => s.status === 'running') ?? steps.at(-1))?.position ?? null;
}

export interface EvidenceView {
  kind: Evidence['kind'];
  label: string;
  /** Text to show, pretty-printed when it is JSON. */
  text?: string;
  /** An image to show: a signed link, or the inline image. */
  image?: string;
  /** A video to play: a signed link. */
  video?: string;
  /** A link to download the file. */
  link?: string;
  /** How to use the file. */
  note?: string;
  /** Why the file is not available. */
  missing?: string;
  /** A USSD session, shown as a conversation between the phone and the application. */
  conversation?: UssdConversation;
  /** A web or mobile step's actions, one line each. */
  actions?: ActionLine[];
  /** A load test's results: the numbers, the thresholds and the requests over time. */
  loadTest?: LoadTestView;
}

/** The content type of a load test's results (ADR 0063): `{ result, series }` as JSON, inline in stored results. */
export const PERF_RESULTS_TYPE = 'application/x-load-test-results+json';

/** One headline number of a load test. */
export interface LoadTestNumber {
  label: string;
  value: string;
}

export interface LoadTestThreshold {
  name: string;
  limit: string;
  /** What the test measured, in the threshold's unit. */
  actual: string;
  passed: boolean;
}

/** One 5-second slice of a load test. */
export interface LoadTestSlice {
  /** Seconds from the start. */
  at: number;
  requests: number;
  failed: number;
  /** Requests a second. */
  throughput: number;
  /** Failed requests a second. */
  failedPerSecond: number;
  p50: number;
  p95: number;
  max: number;
}

export interface LoadTestView {
  /** For example "1,240 requests from 20 users in 1m 2s". */
  heading: string;
  numbers: LoadTestNumber[];
  thresholds: LoadTestThreshold[];
  slices: LoadTestSlice[];
}

/** Milliseconds as people read them: 85 ms, 1.24 s. */
export function millis(ms: number): string {
  if (ms < 1000) return `${Math.round(ms * 10) / 10} ms`;
  return `${Math.round(ms / 10) / 100} s`;
}

const plural = (n: number, word: string): string => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Reads a load test's results (see PERF_RESULTS_TYPE); undefined when they cannot be read. */
export function loadTestView(content: string): LoadTestView | undefined {
  let parsed: { result?: Record<string, unknown>; series?: unknown };
  try {
    parsed = JSON.parse(content) as typeof parsed;
  } catch {
    return undefined;
  }
  const r = parsed.result;
  if (!r || typeof r !== 'object' || !Array.isArray(parsed.series)) return undefined;
  const latency = (r.latency ?? {}) as Record<string, unknown>;
  const requests = num(r.requests);
  const errorPercent = Math.round(num(r.errorRate) * 10_000) / 100;
  const thresholds = (Array.isArray(r.thresholds) ? r.thresholds : []).map((t: Record<string, unknown>) => {
    const name = String(t.name ?? '');
    const actual = num(t.actual);
    return {
      name,
      limit: String(t.limit ?? ''),
      actual: name === 'errors' ? `${actual}%` : name === 'throughput' ? `${actual}/s` : millis(actual),
      passed: t.passed === true,
    };
  });
  const slices = (parsed.series as Record<string, unknown>[]).map((b) => ({
    at: num(b.at),
    requests: num(b.requests),
    failed: num(b.failed),
    throughput: num(b.throughput),
    failedPerSecond: Math.round((num(b.failed) / 5) * 10) / 10,
    p50: num(b.p50),
    p95: num(b.p95),
    max: num(b.max),
  }));
  return {
    heading: `${plural(requests, 'request')} from ${plural(num(r.users), 'user')} in ${formatDuration(num(r.durationMs))}`,
    numbers: [
      { label: 'Requests a second', value: String(num(r.throughput)) },
      { label: 'Failed', value: `${num(r.failed).toLocaleString('en')} (${errorPercent}%)` },
      { label: 'Average', value: millis(num(latency.avg)) },
      { label: 'Half within (p50)', value: millis(num(latency.p50)) },
      { label: '95% within (p95)', value: millis(num(latency.p95)) },
      { label: '99% within (p99)', value: millis(num(latency.p99)) },
      { label: 'Slowest', value: millis(num(latency.max)) },
    ],
    thresholds,
    slices,
  };
}

/** Round axis ticks from 0 to just above `max`: 4 or 5 steps of 1, 2 or 5 times a power of ten. */
export function axisTicks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = ([1, 2, 5, 10].find((m) => m * power >= rough) ?? 10) * power;
  const ticks: number[] = [];
  for (let t = 0; t < max + step; t += step) ticks.push(Math.round(t * 1e6) / 1e6);
  return ticks;
}

/** The content type the engine gives web and mobile action transcripts; they stay inline in stored results. */
export const ACTION_LOG_TYPE = 'text/x-action-log';

export interface ActionLine {
  /** `passed` (✓), `failed` (✗), or `note` for other lines, such as how a scroll went. */
  status: 'passed' | 'failed' | 'note';
  text: string;
}

/** Reads an action transcript (see ACTION_LOG_TYPE): lines starting with ✓ passed, with ✗ failed. */
export function actionLines(text: string): ActionLine[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const mark = line.trimStart()[0];
      const rest = line.trimStart().slice(1).trim();
      return mark === '✓' ? { status: 'passed', text: rest } : mark === '✗' ? { status: 'failed', text: rest } : { status: 'note', text: line.trim() };
    });
}

/** The content type the engine gives USSD session transcripts (ADR 0044); they stay inline in stored results. */
export const USSD_SESSION_TYPE = 'text/x-ussd-session';

export interface UssdTurn {
  /** `phone`: what was dialled or replied. `app`: a screen. `note`: how the session ended. */
  from: 'phone' | 'app' | 'note';
  text: string;
}

export interface UssdConversation {
  /** The first line, for example "Dial *123# from 254700000001 (session cw-…)". */
  heading: string;
  turns: UssdTurn[];
}

const USSD_NOTES: Record<string, string> = {
  '(session ended)': 'The application ended the session.',
  '(no screen)': 'No screen came back in time.',
  '(error)': 'The application did not answer with a screen.',
};

/** Reads a USSD session transcript (see USSD_SESSION_TYPE) into turns. */
export function ussdConversation(text: string): UssdConversation {
  const [heading = '', ...lines] = text.split(/\r?\n/);
  const turns: UssdTurn[] = [];
  const dialled = /^Dial (\S+)/.exec(heading)?.[1];
  if (dialled) turns.push({ from: 'phone', text: dialled });
  let screen: string[] | undefined;
  const endScreen = (): void => {
    if (screen) turns.push({ from: 'app', text: screen.join('\n') });
    screen = undefined;
  };
  for (const line of lines) {
    if (line.startsWith('> ')) {
      endScreen();
      turns.push({ from: 'phone', text: line.slice(2) });
    } else if (line.startsWith('  ')) {
      (screen ??= []).push(line.slice(2));
    } else if (USSD_NOTES[line]) {
      endScreen();
      turns.push({ from: 'note', text: USSD_NOTES[line] ?? line });
    } else {
      endScreen();
    }
  }
  endScreen();
  return { heading, turns };
}

/** How a piece of evidence is shown. Screenshots come from evidence storage through their signed link. */
export function viewEvidence(e: Evidence): EvidenceView {
  const base = { kind: e.kind, label: e.label };
  if (e.omitted) return { ...base, missing: e.omitted };
  if (e.kind === 'screenshot') {
    if (e.download?.url) return { ...base, image: e.download.url, link: e.download.url };
    if (e.content && /^image\//.test(e.contentType ?? 'image/png')) return { ...base, image: `data:${e.contentType ?? 'image/png'};base64,${e.content}` };
    return { ...base, missing: 'The screenshot is not available. Evidence storage may not be set up (CW_ARTIFACTS_*).' };
  }
  if (e.kind === 'video' || e.kind === 'trace') {
    if (!e.download?.url) {
      return {
        ...base,
        missing: e.artifact
          ? 'The file is kept in evidence storage, but this API cannot make download links.'
          : 'The recording is not available. Evidence storage may not be set up (CW_ARTIFACTS_*).',
      };
    }
    return e.kind === 'video' ? { ...base, video: e.download.url, link: e.download.url } : { ...base, link: e.download.url, note: TRACE_NOTE };
  }
  if (e.artifact) {
    if (e.download?.url) return { ...base, link: e.download.url, ...(e.content ? { text: e.content } : {}) };
    return { ...base, missing: 'The file is kept in evidence storage, but this API cannot make download links.' };
  }
  if (e.contentType === USSD_SESSION_TYPE && e.content) return { ...base, conversation: ussdConversation(e.content) };
  if (e.contentType === ACTION_LOG_TYPE && e.content) return { ...base, actions: actionLines(e.content) };
  if (e.contentType === PERF_RESULTS_TYPE && e.content) {
    const loadTest = loadTestView(e.content);
    if (loadTest) return { ...base, loadTest };
  }
  return { ...base, text: pretty(e.content, e.contentType) };
}

/** How to open a Playwright trace. */
export const TRACE_NOTE =
  'Download the trace and open it at trace.playwright.dev (the file stays in your browser) or with npx playwright show-trace. It shows every action with the page, network and console. Values typed from secrets are in it, so share it with care.';

/** The recordings of the flow run (or data row) a step belongs to. */
export function recordingsFor(run: Pick<RunDetail, 'recordings'>, step: Pick<RunStep, 'file' | 'flowId' | 'row'>): Evidence[] {
  return (run.recordings ?? []).filter((r) => r.flowId === step.flowId && r.file === step.file && r.row === step.row).flatMap((r) => r.evidence);
}

function pretty(text: string, contentType: string | undefined): string {
  // A response is often "HTTP 200\n\n{json}": pretty-print JSON that starts a line (or the text, for JSON types).
  const line = /(^|\n)\s*[{[]/.exec(text);
  const at = line ? line.index + line[0].length - 1 : /json/i.test(contentType ?? '') ? text.search(/[{[]/) : -1;
  if (at < 0) return text;
  try {
    return `${text.slice(0, at)}${JSON.stringify(JSON.parse(text.slice(at)), null, 2)}`;
  } catch {
    return text;
  }
}

/** A value from a step (expected, actual, extracted) as short text. */
export function showValue(value: unknown): string {
  if (value === undefined) return '(nothing)';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/** The most tests of a run that may run at the same time (the API's limit, ADR 0036). */
export const MAX_PARALLEL_FLOWS = 16;

/** The choices of the "tests at the same time" fields: 1 to 16. */
export const PARALLEL_CHOICES: readonly number[] = Array.from({ length: MAX_PARALLEL_FLOWS }, (_, i) => i + 1);

/** The choice of "tests at the same time" from a form field; undefined when it is not a whole number from 1 to 16. */
export function parseParallelFlows(text: string | null | undefined): number | undefined {
  const value = (text ?? '').trim();
  if (value === '') return 1;
  if (!/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n >= 1 && n <= MAX_PARALLEL_FLOWS ? n : undefined;
}

export const PARALLEL_FLOWS_PROBLEM = `Choose how many tests run at the same time, from 1 to ${MAX_PARALLEL_FLOWS}.`;

/** How many tests a run lets run at the same time, in words, or undefined when they run one after another. */
export function describeParallelFlows(sel: Pick<Run['selection'], 'parallelFlows'>): string | undefined {
  const n = sel.parallelFlows ?? 1;
  return n > 1 ? `Up to ${n} tests at the same time` : undefined;
}

/** A web target in words, the way step messages name it: `button "Sign in"`, `label "Agent ID"`, `css "#go"`. */
export function targetWords(t: WebTarget): string {
  if (typeof t === 'string') return `css "${t}"`;
  const q = (v: unknown): string => `"${String(v)}"`;
  if (typeof t['role'] === 'string') return t['name'] !== undefined ? `${t['role']} ${q(t['name'])}` : String(t['role']);
  for (const [key, words] of [
    ['label', 'label'],
    ['testId', 'test id'],
    ['placeholder', 'placeholder'],
    ['text', 'text'],
    ['title', 'title'],
    ['alt', 'alt text'],
    ['css', 'css'],
  ] as const) {
    if (t[key] !== undefined) return `${words} ${q(t[key])}`;
  }
  return JSON.stringify(t);
}

/** How a step healed (heal: use), in one line, or undefined when it did not. */
export function healedLine(step: Pick<RunStep, 'heal'>): string | undefined {
  const heal = step.heal;
  if (!heal?.used || !heal.candidate) return undefined;
  const how = heal.carried ? 'found earlier in this run' : `match ${heal.candidate.score}`;
  return `Action ${heal.action + 1}: ${targetWords(heal.from)} was missing, so the run used ${heal.candidate.description} instead (${how}).`;
}

/** The run form's choices for missing elements, with the empty value meaning "as the environment says". */
export const HEAL_CHOICES: { value: '' | HealMode; label: string }[] = [
  { value: '', label: 'As the environment says' },
  { value: 'suggest', label: 'Suggest a fix, and fail the step' },
  { value: 'use', label: 'Use the likely element, and mark the step healed' },
  { value: 'off', label: 'Do not look' },
];

/** What a run did about missing elements, in words, or undefined when it followed each environment. */
export function describeHeal(sel: Pick<Run['selection'], 'heal'>): string | undefined {
  const choice = HEAL_CHOICES.find((c) => c.value !== '' && c.value === sel.heal);
  return choice ? `Missing elements: ${choice.label.charAt(0).toLowerCase()}${choice.label.slice(1)}` : undefined;
}

/** The body of POST /v1/projects/:p/runs from the run form, or the problem and the field it is about. */
export function startRunBody(input: { environment: string; paths?: string[]; tags?: string[]; failFast?: boolean; parallelFlows?: string; heal?: string }): {
  body?: Record<string, unknown>;
  problem?: string;
  field?: 'environment' | 'parallelFlows';
} {
  if (!input.environment) return { problem: 'Choose the environment to run against.', field: 'environment' };
  const parallelFlows = parseParallelFlows(input.parallelFlows);
  if (parallelFlows === undefined) return { problem: PARALLEL_FLOWS_PROBLEM, field: 'parallelFlows' };
  const body: Record<string, unknown> = { environment: input.environment };
  if (input.paths && input.paths.length > 0) body['paths'] = input.paths;
  if (input.tags && input.tags.length > 0) body['tags'] = input.tags;
  if (input.failFast) body['failFast'] = true;
  if (parallelFlows > 1) body['parallelFlows'] = parallelFlows;
  if ((HEAL_MODES as readonly string[]).includes(input.heal ?? '')) body['heal'] = input.heal;
  return { body };
}

/**
 * The body of POST /v1/projects/:p/runs that starts this run again (build plan 11.5b): the same tests, environment,
 * options and seed, so generated values repeat. The tests and data sets are read as they are now.
 */
export function rerunBody(run: Pick<Run, 'environment' | 'selection'>): Record<string, unknown> {
  const sel = run.selection;
  const body: Record<string, unknown> = {};
  if (run.environment) body['environment'] = run.environment;
  if (sel.paths && sel.paths.length > 0) body['paths'] = sel.paths;
  if (sel.tags && sel.tags.length > 0) body['tags'] = sel.tags;
  if (sel.excludeTags && sel.excludeTags.length > 0) body['excludeTags'] = sel.excludeTags;
  if (typeof sel.row === 'number') body['row'] = sel.row;
  if (sel.failFast) body['failFast'] = true;
  if (typeof sel.parallelFlows === 'number' && sel.parallelFlows > 1) body['parallelFlows'] = sel.parallelFlows;
  if (sel.seed) body['seed'] = sel.seed;
  if (sel.heal) body['heal'] = sel.heal;
  return body;
}import type { TriageView } from './triage.ts';

