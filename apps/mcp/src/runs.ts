/**
 * The run tools (ADR 0046, build plan 10.3): start a run and wait a while for it, list a project's runs, and read
 * one run with its failed steps and evidence links. Runs act on the systems under test, so `start_run` is the one
 * tool that is not read-only; the API checks that the token has the Runner role.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { seg, type ApiClient } from './api-client.js';
import { count, cut, DATA_NOTE } from './text.js';
import { answer, attempt, ProjectArg, READ_ONLY, TagsArg } from './tools.js';

// ---- What the API answers (only the fields used here) ----

interface ApiRun {
  id: string;
  project: { id: string; slug: string };
  environment: string | null;
  status: string;
  selection: { paths?: string[] | null; tags?: string[] | null; excludeTags?: string[] | null; row?: number | null; seed?: string };
  trigger: string;
  createdBy: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  summary: ApiSummary | null;
}
interface ApiSummary {
  durationMs?: number;
  steps?: { total: number; passed: number; failed: number; error: number; skipped: number; notCompiled: number; healed?: number };
  flows?: { file: string | null; flowId: string; flowName: string; status: string; durationMs: number; rows?: { row: number; label: string; status: string }[] }[];
  problems?: { file: string; message: string }[];
  notRun?: { file: string; reason?: string }[];
}
interface ApiEvidence {
  kind?: string;
  label?: string;
  content?: string;
  download?: { url: string; expiresAt: string } | null;
  omitted?: string;
  note?: string;
}
interface ApiAssertion {
  path: string;
  expected: unknown;
  actual: unknown;
  pass: boolean;
  message: string;
}
interface ApiStep {
  file: string | null;
  flowId: string;
  row: number | null;
  rowLabel: string | null;
  phase: string;
  stepId: string;
  label: string | null;
  channel: string;
  status: string;
  attempts: number;
  durationMs: number;
  message: string | null;
  assertions: ApiAssertion[];
  extracted: Record<string, unknown>;
  evidence: ApiEvidence[];
  /** What healing found or used (ADR 0048); null when it did not look. */
  heal?: { action: number; candidate?: { description: string; score: number }; used?: boolean; carried?: boolean } | null;
}
interface ApiRunDetail extends ApiRun {
  steps: ApiStep[];
  recordings?: { file: string | null; flowId: string; row: number | null; evidence: ApiEvidence[] }[];
  defects?: { test: string; state: string; issueKey: string | null; url: string | null }[];
}

// ---- What the tools answer ----

const Counts = z.object({
  total: z.number().int(),
  passed: z.number().int(),
  failed: z.number().int(),
  error: z.number().int(),
  skipped: z.number().int(),
  notCompiled: z.number().int(),
  healed: z.number().int().optional().describe('Passed steps that went on with a healed target (heal: use); they count as passed too'),
});
const Evidence = z.object({
  kind: z.string().describe('request, response, transcript, query, message, log, screenshot, video or trace'),
  label: z.string(),
  link: z.string().nullable().describe('A short-lived download link for a stored file, or null'),
  linkExpiresAt: z.string().nullable(),
  note: z.string().nullable().describe('Why there is no link, when there is none for a file'),
  text: z.string().nullable().optional().describe('The evidence text kept with the step (with outputs: true)'),
});
const Check = z.object({ path: z.string(), expected: z.string(), actual: z.string(), message: z.string() });
const Step = z.object({
  file: z.string().nullable(),
  flowId: z.string(),
  row: z.number().int().nullable().describe('The dataset row, for flows that run once per row'),
  rowLabel: z.string().nullable(),
  phase: z.string().describe('setup, steps or teardown'),
  stepId: z.string(),
  name: z.string().nullable(),
  channel: z.string(),
  status: z.string().describe('passed, failed, error, skipped or not_compiled'),
  attempts: z.number().int(),
  durationMs: z.number(),
  message: z.string().nullable().describe('What went wrong, from the run'),
  healed: z.string().nullable().describe('How the step healed when its element was missing (heal: use), or null'),
  failedChecks: z.array(Check).describe('Each assertion that failed: what the flow expected and what it got'),
  checks: z.array(Check.extend({ pass: z.boolean() })).optional().describe('Every assertion (with outputs: true)'),
  extracted: z.record(z.string(), z.string()).optional().describe('Values the step extracted (with outputs: true)'),
  evidence: z.array(Evidence),
});
const RunReport = z.object({
  runId: z.string(),
  project: z.string(),
  environment: z.string().nullable(),
  status: z.string().describe('queued, running, passed, failed, incomplete, cancelled or error'),
  finished: z.boolean(),
  trigger: z.string().describe('How it was started: api, mcp, schedule or pull_request'),
  startedBy: z.string(),
  queuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  message: z.string().nullable().describe('Why the run ended in error'),
  seed: z.string().nullable().describe('The seed of generated values (gen.*); start_run with it repeats them'),
  counts: Counts.nullable().describe('Step counts, once the run has finished'),
  flows: z.array(
    z.object({
      file: z.string().nullable(),
      flowId: z.string(),
      name: z.string(),
      status: z.string(),
      durationMs: z.number(),
      rows: z.array(z.object({ row: z.number().int(), label: z.string(), status: z.string() })).nullable(),
    }),
  ),
  problems: z.array(z.object({ file: z.string(), message: z.string() })).describe('Files that could not run'),
  notRun: z.array(z.object({ file: z.string(), reason: z.string().nullable() })),
  stepsShown: z.enum(['failed', 'all']).describe('failed: only steps that failed, errored or could not be compiled'),
  steps: z.array(Step),
  recordings: z.array(z.object({ file: z.string().nullable(), flowId: z.string(), row: z.number().int().nullable(), evidence: z.array(Evidence) })).describe('Browser videos and traces'),
  defects: z.array(z.object({ test: z.string(), state: z.string(), issueKey: z.string().nullable(), url: z.string().nullable() })).describe('Jira issues filed for failing tests'),
});
type RunReport = z.infer<typeof RunReport>;

const RunIdArg = z.string().trim().min(1, 'give the run id, from start_run or list_runs').max(100).describe('The run id, from start_run or list_runs');
const StepsArg = z.enum(['failed', 'all']).optional().describe('failed (default): only the steps that went wrong; all: every step');
const OutputsArg = z.boolean().optional().describe('Also return every check, extracted values and evidence text (default false; they can be long)');

const FAILED = new Set(['failed', 'error', 'not_compiled']);
const DONE = new Set(['passed', 'failed', 'incomplete', 'cancelled', 'error']);

// ---- Building the answers ----

/** A value from a run as text, cut to size: expected and actual values can be anything. */
function shown(value: unknown): string {
  if (typeof value === 'string') return cut(value);
  const json = JSON.stringify(value);
  return cut(json === undefined ? String(value) : json);
}

function evidenceOf(e: ApiEvidence, outputs: boolean): z.infer<typeof Evidence> {
  const link = e.download?.url ?? null;
  const item: z.infer<typeof Evidence> = {
    kind: e.kind ?? 'file',
    label: cut(e.label ?? '', 500),
    link,
    linkExpiresAt: e.download?.expiresAt ?? null,
    note: e.omitted !== undefined ? cut(e.omitted, 500) : e.note !== undefined ? cut(e.note, 500) : null,
  };
  // Text kept inline with the step (requests, responses, queries); files have a link instead.
  if (outputs) item.text = link === null && typeof e.content === 'string' && e.content !== '' ? cut(e.content) : null;
  return item;
}

/** How a step healed (`heal: use`), in a few words, or null. */
function healedOf(s: ApiStep): string | null {
  const heal = s.heal;
  if (!heal?.used || !heal.candidate) return null;
  const how = heal.carried ? 'healed earlier in this run' : `match ${heal.candidate.score}`;
  return cut(`Action ${heal.action + 1}: the flow's target was missing, so it used ${heal.candidate.description} (${how})`, 500);
}

function stepOf(s: ApiStep, outputs: boolean): z.infer<typeof Step> {
  const check = (a: ApiAssertion) => ({ path: cut(a.path, 500), expected: shown(a.expected), actual: shown(a.actual), message: cut(a.message) });
  const step: z.infer<typeof Step> = {
    file: s.file,
    flowId: cut(s.flowId, 500),
    row: s.row,
    rowLabel: s.rowLabel === null ? null : cut(s.rowLabel, 500),
    phase: s.phase,
    stepId: cut(s.stepId, 500),
    name: s.label === null ? null : cut(s.label, 500),
    channel: s.channel,
    status: s.status,
    attempts: s.attempts,
    durationMs: s.durationMs,
    message: s.message === null ? null : cut(s.message),
    healed: healedOf(s),
    failedChecks: s.assertions.filter((a) => !a.pass).map(check),
    evidence: s.evidence.map((e) => evidenceOf(e, outputs)),
  };
  if (outputs) {
    step.checks = s.assertions.map((a) => ({ ...check(a), pass: a.pass }));
    step.extracted = Object.fromEntries(Object.entries(s.extracted).map(([k, v]) => [cut(k, 200), shown(v)]));
  }
  return step;
}

/** "token:ci", "user:Amina" or "github:amina", without the prefix people do not need. */
const who = (r: ApiRun): string => r.createdBy.replace(/^user:/, '');

export function reportOf(r: ApiRunDetail, steps: 'failed' | 'all', outputs: boolean): RunReport {
  const s = r.summary ?? {};
  return {
    runId: r.id,
    project: r.project.slug,
    environment: r.environment,
    status: r.status,
    finished: r.finishedAt !== null || DONE.has(r.status),
    trigger: r.trigger,
    startedBy: cut(who(r), 500),
    queuedAt: r.queuedAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    durationMs: s.durationMs ?? null,
    message: r.message === null ? null : cut(r.message),
    seed: r.selection.seed ?? null,
    counts: s.steps ?? null,
    flows: (s.flows ?? []).map((f) => ({
      file: f.file,
      flowId: cut(f.flowId, 500),
      name: cut(f.flowName, 500),
      status: f.status,
      durationMs: f.durationMs,
      rows: f.rows ? f.rows.map((x) => ({ row: x.row, label: cut(x.label, 500), status: x.status })) : null,
    })),
    problems: (s.problems ?? []).map((p) => ({ file: p.file, message: cut(p.message) })),
    notRun: (s.notRun ?? []).map((n) => ({ file: n.file, reason: n.reason === undefined ? null : cut(n.reason) })),
    stepsShown: steps,
    steps: r.steps.filter((x) => steps === 'all' || FAILED.has(x.status)).map((x) => stepOf(x, outputs)),
    recordings: (r.recordings ?? []).map((x) => ({ file: x.file, flowId: cut(x.flowId, 500), row: x.row, evidence: x.evidence.map((e) => evidenceOf(e, outputs)) })),
    defects: (r.defects ?? []).map((d) => ({ test: cut(d.test, 500), state: d.state, issueKey: d.issueKey, url: d.url })),
  };
}

/** The one-line summary: the server's own words, with step names (from flows) kept short. */
export function headline(r: RunReport): string {
  if (!r.finished) {
    return `Run ${r.runId} is still ${r.status}. Call get_run with runId ${r.runId} later for the result.`;
  }
  if (r.status === 'error') return `Run ${r.runId} ended in error before its steps finished. See message.`;
  const c = r.counts;
  const total = c ? `${c.passed} of ${count(c.total, 'step')} passed${c.healed ? ` (${c.healed} through a heal)` : ''}` : 'no step counts';
  const bad = r.steps.filter((s) => FAILED.has(s.status));
  const where = bad.length
    ? `; first failure: step ${cut(bad[0]?.stepId ?? '', 100)}${bad[0]?.file ? ` in ${bad[0].file}` : ''}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}`
    : '';
  const problems = r.problems.length ? `; ${count(r.problems.length, 'file')} could not run` : '';
  return `Run ${r.runId} ${r.status}: ${total}${where}${problems}.`;
}

function describeSelection(s: ApiRun['selection']): string {
  const parts: string[] = [];
  if (s.paths?.length) parts.push(`paths ${s.paths.join(', ')}`);
  if (s.tags?.length) parts.push(`tags ${s.tags.join(' and ')}`);
  if (s.excludeTags?.length) parts.push(`not tags ${s.excludeTags.join(', ')}`);
  if (s.row) parts.push(`row ${s.row}`);
  return parts.length ? cut(parts.join('; '), 500) : 'all flows';
}

// ---- The tools ----

export interface RunToolOptions {
  /** How often start_run reads a run it is waiting for; default 2 seconds. */
  pollMs?: number;
}

export const MAX_WAIT_SECONDS = 300;

export function registerRunTools(server: McpServer, api: ApiClient, options: RunToolOptions = {}): void {
  const pollMs = options.pollMs ?? 2000;
  const read = (runId: string) => api.get<ApiRunDetail>(`/runs/${seg(runId)}`);

  server.registerTool(
    'start_run',
    {
      title: 'Run tests',
      description: `Starts a test run in a project: the files or folders in paths, or the flows matching tags, or every flow. The tests act on the systems they test (they create and change data, then clean up), so start them only when the user wants them run. Needs a token with the Runner role. By default waits up to waitSeconds (60) and answers the result like get_run; a run still going is answered with its id, to read later with get_run. ${DATA_NOTE}`,
      inputSchema: z.object({
        project: ProjectArg,
        paths: z.array(z.string().trim().min(1).max(500)).min(1).max(100).optional().describe('Flow files or folders inside the project, as list_flows gives them'),
        tags: TagsArg,
        excludeTags: TagsArg.describe('Leave out flows with any of these tags'),
        environment: z.string().trim().min(1).max(200).optional().describe('Where to run, from list_environments; without one, flows run with no environment values'),
        row: z.number().int().min(1).optional().describe('Run only this dataset row (1-based); needs exactly one flow with a dataset'),
        failFast: z.boolean().optional().describe('Stop at the first failing flow'),
        seed: z.string().trim().max(64).optional().describe('Repeat the generated values (gen.*) of an earlier run: its seed, from get_run'),
        heal: z
          .enum(['off', 'suggest', 'use'])
          .optional()
          .describe("When a web element is missing: suggest names the likely one (the step still fails), use goes on with it (the step passes, marked healed), off does not look. Default: the environment's setting"),
        wait: z.boolean().optional().describe('Wait for the result (default true)'),
        waitSeconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe(`How long to wait, 1 to ${MAX_WAIT_SECONDS} seconds (default 60)`),
        steps: StepsArg,
        outputs: OutputsArg,
      }),
      outputSchema: RunReport,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) =>
      attempt(async () => {
        const body = {
          paths: args.paths,
          tags: args.tags,
          excludeTags: args.excludeTags,
          environment: args.environment,
          row: args.row,
          failFast: args.failFast,
          seed: args.seed,
          heal: args.heal,
        };
        // Never the API's own wait: true, which holds the call for as long as the run takes (ADR 0046).
        const started = await api.post<ApiRun>(`/projects/${seg(args.project)}/runs`, body);
        let detail: ApiRunDetail = { ...started, steps: [] };
        if (args.wait !== false) {
          const deadline = Date.now() + (args.waitSeconds ?? 60) * 1000;
          const progressToken = ctx.mcpReq._meta?.progressToken;
          let polls = 0;
          for (;;) {
            detail = await read(started.id);
            if (detail.finishedAt !== null || DONE.has(detail.status)) break;
            if (Date.now() + pollMs > deadline || ctx.mcpReq.signal.aborted) break;
            if (progressToken !== undefined) {
              polls += 1;
              await ctx.mcpReq
                .notify({
                  method: 'notifications/progress',
                  params: { progressToken, progress: polls, message: `Run ${started.id} is ${detail.status}: ${count(detail.steps.length, 'step')} done so far.` },
                })
                .catch(() => undefined);
            }
            await sleep(pollMs, ctx.mcpReq.signal);
          }
        }
        const report = reportOf(detail, args.steps ?? 'failed', args.outputs ?? false);
        const lead = report.finished ? '' : `Started run ${report.runId}. `;
        return answer(lead + headline(report), report);
      }),
  );

  server.registerTool(
    'list_runs',
    {
      title: 'List runs',
      description: `Lists a project's latest test runs, newest first: id, status, how it was started (api, mcp, schedule, pull_request), environment, what it ran and step counts. Use get_run for one run's failures. ${DATA_NOTE}`,
      inputSchema: z.object({
        project: ProjectArg,
        limit: z.number().int().min(1).max(50).optional().describe('How many runs (default 10, at most 50)'),
        before: z.string().trim().max(100).optional().describe('The next value from the previous answer, for older runs'),
      }),
      outputSchema: z.object({
        project: z.string(),
        runs: z.array(
          z.object({
            runId: z.string(),
            status: z.string(),
            trigger: z.string(),
            startedBy: z.string(),
            environment: z.string().nullable(),
            selection: z.string().describe('What the run ran: paths, tags, or all flows'),
            flows: z.number().int().nullable(),
            counts: Counts.nullable(),
            queuedAt: z.string(),
            finishedAt: z.string().nullable(),
            durationMs: z.number().nullable(),
          }),
        ),
        next: z.string().nullable().describe('Pass as before for older runs; null when there are none'),
      }),
      annotations: READ_ONLY,
    },
    async ({ project, limit, before }) =>
      attempt(async () => {
        const page = await api.get<{ runs: ApiRun[]; next: string | null }>(`/projects/${seg(project)}/runs`, { limit: limit ?? 10, before });
        const runs = page.runs.map((r) => ({
          runId: r.id,
          status: r.status,
          trigger: r.trigger,
          startedBy: cut(who(r), 500),
          environment: r.environment,
          selection: describeSelection(r.selection),
          flows: r.summary?.flows?.length ?? null,
          counts: r.summary?.steps ?? null,
          queuedAt: r.queuedAt,
          finishedAt: r.finishedAt,
          durationMs: r.summary?.durationMs ?? null,
        }));
        const latest = runs[0] ? `; latest ${runs[0].status}` : '';
        return answer(`${count(runs.length, 'run')} in ${project}${latest}.`, { project, runs, next: page.next });
      }),
  );

  server.registerTool(
    'get_run',
    {
      title: 'Read a run',
      description: `Reads one test run: its status, step counts, each flow's result, and each step that failed with its flow, phase, name, channel, message, the checks that failed (expected and actual) and evidence as short-lived download links. steps: "all" lists every step. ${DATA_NOTE}`,
      inputSchema: z.object({ runId: RunIdArg, steps: StepsArg, outputs: OutputsArg }),
      outputSchema: RunReport,
      annotations: READ_ONLY,
    },
    async ({ runId, steps, outputs }): Promise<CallToolResult> =>
      attempt(async () => {
        const report = reportOf(await read(runId), steps ?? 'failed', outputs ?? false);
        return answer(headline(report), report);
      }),
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
  });
}
