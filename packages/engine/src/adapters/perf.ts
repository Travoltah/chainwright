/**
 * The performance channel (ADR 0063): a `perf` step sends one request again and again from many virtual users with
 * k6, and passes when its thresholds are met. The engine writes a k6 script from the step, runs k6 as a separate
 * process, and works out the results itself from k6's JSON output: requests, failures, response times and a time
 * series in 5-second buckets. The request reaches k6 in an environment variable, so the script holds no values from
 * the flow, secrets included.
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { DURATION_PATTERN, parseDuration, type Step } from '@chainwright/flow-schema';
import { EngineError, StepError } from '../errors.js';
import type { AdapterContext, ChannelAdapter, Evidence, StepOutput } from './types.js';

const PerfConfigSchema = z.strictObject({
  /** The only hosts load tests may call: exact names, or `*.example.com` for any name under it. */
  hosts: z
    .array(z.string().regex(/^(\*\.)?[a-z0-9.-]+(:\d+)?$/i, 'List host names such as api.staging.example.com or *.test.example.com, without http://'))
    .min(1, 'List at least one host that load tests may call'),
  maxUsers: z.number().int().min(1).max(10_000).default(100),
  maxDuration: z.string().regex(DURATION_PATTERN, 'Use a duration such as 10m or 1h').default('10m'),
  /** The k6 program: a path, or a name on the PATH. */
  k6: z.string().min(1).default('k6'),
});

export type PerfConfig = z.output<typeof PerfConfigSchema>;

/** Reads the environment's perf: section; undefined when there is none. */
export function parsePerfConfig(raw: unknown): PerfConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = PerfConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `.${first.path.map(String).join('.')}` : '';
    throw new EngineError(`perf${where}: ${first?.message ?? 'invalid settings'}`);
  }
  return parsed.data;
}

/**
 * The perf: section for runs through the API and the orchestrator. The k6 program is the worker's own setting
 * (CW_K6, default k6 on the PATH), never the environment's: environments are edited in the studio, and the program
 * they named would run on the worker.
 */
export function parsePerfConfigForRuns(raw: unknown, k6: string | undefined = process.env['CW_K6']): PerfConfig | undefined {
  const config = parsePerfConfig(raw);
  return config && { ...config, k6: k6 || 'k6' };
}

type PerfStep = Extract<Step, { channel: 'perf' }>;
type Thresholds = NonNullable<NonNullable<PerfStep['profile']>['thresholds']>;
type HttpRequest = Exclude<NonNullable<PerfStep['request']>, { from: string }>;

/** The response-time thresholds, with k6's names for them and how a message says them. */
const TIMES: { key: keyof Thresholds; k6: string; words: (actual: string) => string }[] = [
  { key: 'avg', k6: 'avg', words: (a) => `responses took ${a} on average` },
  { key: 'p50', k6: 'med', words: (a) => `half of responses took up to ${a}` },
  { key: 'p90', k6: 'p(90)', words: (a) => `90% of responses took up to ${a}` },
  { key: 'p95', k6: 'p(95)', words: (a) => `95% of responses took up to ${a}` },
  { key: 'p99', k6: 'p(99)', words: (a) => `99% of responses took up to ${a}` },
  { key: 'max', k6: 'max', words: (a) => `the slowest response took ${a}` },
];

/** What a threshold asked for and what the test measured. */
export interface ThresholdResult {
  name: string;
  /** As written in the flow: 800ms, 1%, 20/s. */
  limit: string;
  /** Measured, in the same unit: milliseconds, a percentage, or requests a second. */
  actual: number;
  passed: boolean;
}

/** One 5-second slice of the test, for charts (ADR 0063). */
export interface PerfBucket {
  /** Seconds from the start of the test. */
  at: number;
  requests: number;
  failed: number;
  /** Requests a second in this slice (over the part of it the test ran in, for the first and last). */
  throughput: number;
  p50: number;
  p95: number;
  max: number;
}

/** The results evidence: `{ result, series }`, the step's output data and the requests over time (LoadTestResults). */
export const PERF_RESULTS_TYPE = 'application/x-load-test-results+json';

/** What the results evidence holds: the run page reads it for its numbers and charts. */
export interface LoadTestResults {
  result: {
    requests: number;
    failed: number;
    errorRate: number;
    throughput: number;
    latency: PerfMeasurements['latency'];
    users: number;
    durationMs: number;
    thresholds: ThresholdResult[];
  };
  series: PerfBucket[];
}
/** The summary transcript's type: kept inline with stored runs, like the series, so the run page can show both. */
export const PERF_SUMMARY_TYPE = 'text/x-load-test-summary';
const BUCKET_MS = 5_000;

/** Durations as people read them: 850 ms, 1.2 s. */
function shown(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(Math.round(ms / 100) / 10).toString()} s`;
}

/** The value at a percentile of sorted numbers, interpolated between neighbours. */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const at = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (at - lo);
}

/** True when the URL's host is one the environment allows. */
export function hostAllowed(url: URL, hosts: readonly string[]): boolean {
  const name = url.hostname.toLowerCase();
  const withPort = url.port ? `${name}:${url.port}` : name;
  return hosts.some((h) => {
    const host = h.toLowerCase();
    if (host.startsWith('*.')) {
      const suffix = host.slice(1);
      return name.endsWith(suffix) || withPort.endsWith(suffix);
    }
    return host === name || host === withPort;
  });
}

/** The k6 script for a step. It reads the request from __ENV, so it holds no value from the flow. */
export function k6Script(profile: NonNullable<PerfStep['profile']>, statuses: number[] | undefined): string {
  const users = profile.users;
  const rampMs = profile.rampUp ? parseDuration(profile.rampUp) : 0;
  const holdMs = parseDuration(profile.duration);
  const thinkS = profile.thinkTime ? parseDuration(profile.thinkTime) / 1000 : 0;
  const scenario = rampMs > 0
    ? { executor: 'ramping-vus', startVUs: 0, stages: [{ duration: `${rampMs}ms`, target: users }, { duration: `${holdMs}ms`, target: users }], gracefulRampDown: '0s' }
    : { executor: 'constant-vus', vus: users, duration: `${holdMs}ms` };
  const t = thresholdsOf(profile.thresholds);
  const k6Thresholds: Record<string, string[]> = {};
  const times = TIMES.filter((x) => t[x.key]).map((x) => `${x.k6}<=${parseDuration(t[x.key] as string)}`);
  if (times.length) k6Thresholds['http_req_duration'] = times;
  if (t.errors) k6Thresholds['http_req_failed'] = [`rate<=${Number(t.errors.slice(0, -1)) / 100}`];
  if (t.throughput) k6Thresholds['http_reqs'] = [`rate>=${Number(t.throughput.slice(0, -2))}`];
  const options = { scenarios: { load: scenario }, thresholds: k6Thresholds, discardResponseBodies: true, summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'] };
  return [
    '// Written by Chainwright for a perf step (ADR 0063). The request comes from CW_REQUEST, so nothing from the flow is here.',
    "import http from 'k6/http';",
    "import { sleep } from 'k6';",
    '',
    'const request = JSON.parse(__ENV.CW_REQUEST);',
    `export const options = ${JSON.stringify(options, null, 2)};`,
    ...(statuses ? [`http.setResponseCallback(http.expectedStatuses(${statuses.join(', ')}));`] : ['// Statuses of 400 and above, and no response, count as failed.', 'http.setResponseCallback(http.expectedStatuses({ min: 100, max: 399 }));']),
    '',
    'export default function () {',
    '  http.request(request.method, request.url, request.body, { headers: request.headers });',
    ...(thinkS > 0 ? [`  sleep(${thinkS});`] : []),
    '}',
    '',
  ].join('\n');
}

/** The thresholds a step is held to: its own, or errors: 1% when it has none. */
function thresholdsOf(t: Thresholds | undefined): Thresholds {
  return t && Object.values(t).some((v) => v !== undefined) ? t : { errors: '1%' };
}

/** What k6 is asked to send: the query joined to the URL, and an object body as JSON. */
function requestFor(request: HttpRequest): { method: string; url: string; headers: Record<string, string>; body: string | null } {
  const url = new URL(request.url);
  for (const [k, v] of Object.entries(request.query ?? {})) url.searchParams.set(k, String(v));
  const headers: Record<string, string> = { ...(request.headers ?? {}) };
  let body: string | null = null;
  if (request.body !== undefined && request.body !== null) {
    if (typeof request.body === 'string') body = request.body;
    else {
      body = JSON.stringify(request.body);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
  }
  return { method: request.method ?? 'GET', url: url.toString(), headers, body };
}

/** Numbers grown as samples arrive, without holding millions of boxed numbers. */
class Samples {
  private data = new Float64Array(1024);
  length = 0;
  push(v: number): void {
    if (this.length === this.data.length) {
      const bigger = new Float64Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.length++] = v;
  }
  sorted(): Float64Array {
    return this.data.slice(0, this.length).sort();
  }
}

/** The measurements of a test, from k6's JSON output (one JSON object a line). */
export interface PerfMeasurements {
  requests: number;
  failed: number;
  durationMs: number;
  latency: { avg: number; p50: number; p90: number; p95: number; p99: number; max: number };
  series: PerfBucket[];
}

/** Reads k6's JSON output: http_req_duration points are requests and their times, http_req_failed points say which failed. */
export async function measure(file: string): Promise<PerfMeasurements> {
  const all = new Samples();
  let sum = 0;
  let failed = 0;
  let first = Infinity;
  let last = -Infinity;
  const buckets = new Map<number, { times: Samples; failed: number }>();
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    // Most lines are other metrics; skip them before parsing.
    const isDuration = line.includes('"http_req_duration"');
    const isFailed = !isDuration && line.includes('"http_req_failed"');
    if ((!isDuration && !isFailed) || !line.includes('"Point"')) continue;
    let point: { type?: string; metric?: string; data?: { time?: string; value?: number } };
    try {
      point = JSON.parse(line) as typeof point;
    } catch {
      continue;
    }
    if (point.type !== 'Point' || typeof point.data?.value !== 'number') continue;
    const time = Date.parse(point.data.time ?? '');
    if (!Number.isFinite(time)) continue;
    first = Math.min(first, time);
    last = Math.max(last, time);
    const key = Math.floor(time / BUCKET_MS);
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, (bucket = { times: new Samples(), failed: 0 }));
    if (point.metric === 'http_req_duration') {
      all.push(point.data.value);
      sum += point.data.value;
      bucket.times.push(point.data.value);
    } else if (point.metric === 'http_req_failed' && point.data.value > 0) {
      failed++;
      bucket.failed++;
    }
  }
  const sorted = all.sorted();
  const requests = sorted.length;
  const round = (n: number): number => Math.round(n * 10) / 10;
  const start = Number.isFinite(first) ? Math.floor(first / BUCKET_MS) : 0;
  const series = [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([key, b]) => {
      const times = b.times.sorted();
      // The first and last slices cover part of 5 seconds: divide by the time the test ran in them (at least a second).
      const span = Math.max(1000, Math.min((key + 1) * BUCKET_MS, last) - Math.max(key * BUCKET_MS, first));
      return {
        at: (key - start) * (BUCKET_MS / 1000),
        requests: times.length,
        failed: b.failed,
        throughput: round(times.length / (span / 1000)),
        p50: round(percentile(times, 50)),
        p95: round(percentile(times, 95)),
        max: round(times.length ? (times[times.length - 1] as number) : 0),
      };
    });
  return {
    requests,
    failed,
    durationMs: requests ? Math.max(1, last - first) : 0,
    latency: {
      avg: round(requests ? sum / requests : 0),
      p50: round(percentile(sorted, 50)),
      p90: round(percentile(sorted, 90)),
      p95: round(percentile(sorted, 95)),
      p99: round(percentile(sorted, 99)),
      max: round(requests ? (sorted[requests - 1] as number) : 0),
    },
    series,
  };
}

/** Each threshold, what was measured, and whether it was met. */
export function judge(thresholds: Thresholds | undefined, m: PerfMeasurements, throughput: number): { results: ThresholdResult[]; missed: string[] } {
  const t = thresholdsOf(thresholds);
  const results: ThresholdResult[] = [];
  const missed: string[] = [];
  for (const x of TIMES) {
    const limit = t[x.key];
    if (!limit) continue;
    const actual = m.latency[x.key as keyof PerfMeasurements['latency']];
    const passed = actual <= parseDuration(limit);
    results.push({ name: x.key, limit, actual, passed });
    if (!passed) missed.push(`${x.words(shown(actual))}; the limit is ${shown(parseDuration(limit))}`);
  }
  if (t.errors) {
    const actual = m.requests ? Math.round((m.failed / m.requests) * 10_000) / 100 : 0;
    const passed = actual <= Number(t.errors.slice(0, -1));
    results.push({ name: 'errors', limit: t.errors, actual, passed });
    if (!passed) missed.push(`${actual}% of requests failed (${m.failed} of ${m.requests}); the limit is ${t.errors}`);
  }
  if (t.throughput) {
    const wanted = Number(t.throughput.slice(0, -2));
    const passed = throughput >= wanted;
    results.push({ name: 'throughput', limit: t.throughput, actual: throughput, passed });
    if (!passed) missed.push(`the test made ${throughput} requests a second; at least ${t.throughput} was asked for`);
  }
  return { results, missed };
}

/** How k6 is started: the program and the arguments before `run`. Tests use a stand-in. */
export type K6Command = (config: PerfConfig) => { command: string; args: string[] };

const defaultK6: K6Command = (config) => ({ command: config.k6, args: [] });

export class PerfAdapter implements ChannelAdapter {
  readonly channel = 'perf' as const;

  constructor(
    private readonly config: PerfConfig | undefined,
    private readonly k6: K6Command = defaultK6,
  ) {}

  async execute(step: Step, ctx: AdapterContext): Promise<StepOutput> {
    if (step.channel !== 'perf' || !step.profile || !step.request) throw new EngineError('A load test needs a profile and a request');
    if ('from' in step.request) throw new EngineError(`The request to copy from "${step.request.from}" was not found`);
    const config = this.config;
    if (!config) {
      throw new EngineError(
        'Load tests run only against hosts the environment allows. Add a perf: section to the environment, for example perf: { hosts: [api.staging.example.com] } (ADR 0063).',
      );
    }
    const profile = step.profile;
    const request = requestFor(step.request);
    const url = new URL(request.url);
    if (!hostAllowed(url, config.hosts)) {
      throw new EngineError(`Load tests may not call ${url.host}: it is not in perf.hosts (${config.hosts.join(', ')}). Add it there if this system may be load tested.`);
    }
    if (profile.users > config.maxUsers) {
      throw new EngineError(`This load test asks for ${profile.users} users; perf.maxUsers allows ${config.maxUsers}. Lower users, or raise perf.maxUsers.`);
    }
    const totalMs = parseDuration(profile.duration) + (profile.rampUp ? parseDuration(profile.rampUp) : 0);
    if (totalMs > parseDuration(config.maxDuration)) {
      throw new EngineError(`This load test lasts ${shown(totalMs)} (rampUp and duration); perf.maxDuration allows ${config.maxDuration}. Shorten it, or raise perf.maxDuration.`);
    }

    const statuses = step.expect?.status === undefined ? undefined : Array.isArray(step.expect.status) ? step.expect.status : [step.expect.status];
    const script = k6Script(profile, statuses);
    const dir = await mkdtemp(join(tmpdir(), 'cw-k6-'));
    try {
      const scriptFile = join(dir, 'load.js');
      const outFile = join(dir, 'samples.json');
      await writeFile(scriptFile, script);
      const { command, args } = this.k6(config);
      ctx.log(`Running k6: ${profile.users} users for ${profile.duration}${profile.rampUp ? ` after ${profile.rampUp} ramping up` : ''}`);
      const run = await runK6(command, [...args, 'run', '--quiet', '--no-color', '--out', `json=${outFile}`, scriptFile], {
        ...process.env,
        CW_REQUEST: JSON.stringify(request),
        K6_NO_USAGE_REPORT: 'true',
      }, ctx.signal);
      // 99 is k6's "thresholds were missed"; the engine judges the thresholds itself below.
      if (run.code !== 0 && run.code !== 99) {
        const said = `${run.stderr}\n${run.stdout}`.trim().split('\n').slice(-8).join('\n');
        throw new EngineError(`k6 stopped with exit code ${run.code} before the test finished${said ? `:\n${said}` : ''}`);
      }
      const m = await measure(outFile).catch(() => undefined);
      if (!m || m.requests === 0) throw new EngineError('k6 ran but sent no requests. Check that the URL is reachable from here and that duration is long enough.');
      const throughput = Math.round((m.requests / (m.durationMs / 1000)) * 10) / 10;
      const { results, missed } = judge(profile.thresholds, m, throughput);
      const errorRate = Math.round((m.failed / m.requests) * 10_000) / 10_000;
      const lines = [
        `${m.requests} requests from ${profile.users} users in ${shown(m.durationMs)}: ${throughput} a second, ${m.failed} failed (${Math.round(errorRate * 10_000) / 100}%)`,
        `Response times: average ${shown(m.latency.avg)}, half within ${shown(m.latency.p50)}, 95% within ${shown(m.latency.p95)}, 99% within ${shown(m.latency.p99)}, slowest ${shown(m.latency.max)}`,
        ...results.map((r) => `${r.passed ? '✓' : '✗'} ${r.name} ${r.limit}`),
      ];
      const summary = lines.join('\n');
      const data: LoadTestResults['result'] = { requests: m.requests, failed: m.failed, errorRate, throughput, latency: m.latency, users: profile.users, durationMs: m.durationMs, thresholds: results };
      const evidence: Evidence[] = [
        { kind: 'transcript', label: 'Load test summary', content: summary, contentType: PERF_SUMMARY_TYPE },
        { kind: 'log', label: 'k6 script', content: script, contentType: 'text/javascript' },
        { kind: 'response', label: 'Load test results', content: JSON.stringify({ result: data, series: m.series } satisfies LoadTestResults), contentType: PERF_RESULTS_TYPE },
        ...(run.stdout.trim() ? [{ kind: 'log' as const, label: 'k6 output', content: run.stdout.trim().slice(-16_000) }] : []),
      ];
      if (missed.length) throw new StepError(`The load test missed ${missed.length === 1 ? 'a threshold' : `${missed.length} thresholds`}: ${missed.join('; ')}`, { failed: true, evidence });
      return { data, text: summary, evidence };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Runs k6 and waits for it; a cancelled step stops it (an interrupt, then a kill after 5 seconds). */
function runK6(command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d: Buffer) => (stdout = (stdout + d.toString()).slice(-64_000)));
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-64_000)));
    const onAbort = (): void => {
      child.kill('SIGINT');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e: NodeJS.ErrnoException) => {
      signal.removeEventListener('abort', onAbort);
      reject(
        e.code === 'ENOENT'
          ? new EngineError(`k6 is not installed here (looked for "${command}"). Install it (https://grafana.com/docs/k6/latest/set-up/install-k6/), or set perf.k6 to where it is.`)
          : e,
      );
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}
