/**
 * The MCP tools (ADR 0046). Each is one or two calls to the public API with the caller's token: the API decides
 * what the token may see and do. Read tools (build plan 10.2): projects, environments, flows, flow source and
 * validation. The run tools are in runs.ts.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ApiCallError, seg, type ApiClient } from './api-client.js';
import { count, cut, DATA_NOTE, MAX_FLOW_CHARS } from './text.js';

// ---- What the API answers (only the fields used here) ----

interface ApiIssue {
  level: 'error' | 'warning';
  path: string;
  message: string;
  line: number | null;
}
type ApiListing =
  | { file: string; id: string; name: string; tags: string[]; channels: string[]; steps: number; rows: number | null; issues: ApiIssue[] }
  | { file: string; invalid: string; issues: ApiIssue[] };
interface ApiOutlineStep {
  phase: 'setup' | 'steps' | 'teardown';
  id: string;
  name: string | null;
  channel: string | null;
  intent: string | null;
  line: number | null;
}
interface ApiProject {
  id: string;
  slug: string;
  name: string;
  flowsPath: string;
  repository: { owner: string; name: string; branch?: string } | null;
}
type ApiEnvironment = { name: string; secrets: string[] } & Record<string, unknown>;

// ---- What the tools answer ----

const Issue = z.object({
  level: z.enum(['error', 'warning']),
  path: z.string().describe('Where in the flow, for example steps[2].request.url'),
  message: z.string(),
  line: z.number().int().nullable().describe('1-based line in the file, when known'),
});
const FlowEntry = z.object({
  file: z.string().describe('Path inside the project, as read_flow and runs take it'),
  id: z.string().nullable(),
  name: z.string().nullable(),
  tags: z.array(z.string()),
  channels: z.array(z.string()),
  steps: z.number().int().nullable(),
  rows: z.number().int().nullable().describe('Dataset rows the flow runs once each, or null without a dataset'),
  runnable: z.boolean().describe('False when the file has errors and cannot run'),
  issues: z.array(Issue),
});
const OutlineStep = z.object({
  phase: z.enum(['setup', 'steps', 'teardown']),
  id: z.string(),
  name: z.string().nullable(),
  channel: z.string().nullable(),
  intent: z.string().nullable().describe('The plain-English intent, for steps written that way'),
  line: z.number().int().nullable(),
});

export const ProjectArg = z.string().trim().min(1, 'give the project slug, for example examples').max(200).describe('The project slug (or id), from list_projects');
const FileArg = z
  .string()
  .trim()
  .min(1, 'give the flow file, for example payments/cash-out.flow.yaml')
  .max(500)
  .describe('Path of the flow file inside the project, as list_flows gives it, for example payments/cash-out.flow.yaml');
export const TagsArg = z
  .array(z.string().trim().min(1).max(200))
  .max(20)
  .optional()
  .describe('Tag groups like cw run --tags: each entry is one group ("smoke,payments" means smoke or payments), and a flow must match every group');

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// ---- Results ----

/** A successful answer: a one-line summary for people, then the data as JSON for clients that show text only. */
export function answer<T extends Record<string, unknown>>(summary: string, data: T): CallToolResult {
  return { content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }], structuredContent: data };
}

/** A failed call as a tool error with a plain message, so the assistant can tell its user what to do. */
export function failure(err: unknown): CallToolResult {
  const text = err instanceof ApiCallError || err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: 'text', text }] };
}

export async function attempt(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (err) {
    return failure(err);
  }
}

const issueOf = (i: ApiIssue): z.infer<typeof Issue> => ({ level: i.level, path: cut(i.path, 500), message: cut(i.message), line: i.line });

function entryOf(l: ApiListing): z.infer<typeof FlowEntry> {
  const issues = l.issues.map(issueOf);
  if ('invalid' in l) return { file: l.file, id: null, name: null, tags: [], channels: [], steps: null, rows: null, runnable: false, issues };
  return { file: l.file, id: cut(l.id, 500), name: cut(l.name, 500), tags: l.tags.map((t) => cut(t, 200)), channels: l.channels, steps: l.steps, rows: l.rows, runnable: true, issues };
}

const outlineOf = (s: ApiOutlineStep): z.infer<typeof OutlineStep> => ({
  phase: s.phase,
  id: cut(s.id, 500),
  name: s.name === null ? null : cut(s.name, 500),
  channel: s.channel,
  intent: s.intent === null ? null : cut(s.intent),
  line: s.line,
});

/** The environment sections a run can use; anything else in the API's answer is bookkeeping. */
const SECTIONS = ['env', 'data', 'databases', 'web', 'ussd', 'sms', 'mobile', 'perf'] as const;

// ---- The tools ----

export function registerReadTools(server: McpServer, api: ApiClient): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List Chainwright projects',
      description: 'Lists the Chainwright test projects this token can see. Each project holds flows (test files) and environments. Use a project slug with the other tools.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        projects: z.array(
          z.object({
            slug: z.string(),
            name: z.string(),
            id: z.string(),
            flowsFrom: z.string().describe('Where the flows come from: a folder, or a GitHub repository'),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () =>
      attempt(async () => {
        const { projects } = await api.get<{ projects: ApiProject[] }>('/projects');
        const list = projects.map((p) => ({
          slug: p.slug,
          name: cut(p.name, 500),
          id: p.id,
          flowsFrom: p.repository ? `GitHub ${p.repository.owner}/${p.repository.name}` : `folder ${p.flowsPath}`,
        }));
        return answer(`${count(list.length, 'project')}${list.length ? `: ${list.map((p) => p.slug).join(', ')}` : ''}.`, { projects: list });
      }),
  );

  server.registerTool(
    'list_environments',
    {
      title: 'List environments',
      description:
        "Lists a project's environments: where its tests can run (for example uat or stack). For each: which sections it sets, its database connection names and the names of the secrets it needs. Setting values and secret values are not shown. Runs take the environment name.",
      inputSchema: z.object({ project: ProjectArg }),
      outputSchema: z.object({
        project: z.string(),
        environments: z.array(
          z.object({
            name: z.string(),
            sections: z.array(z.string()).describe('Which of env, data, databases, web, ussd, sms, mobile and perf it sets'),
            databases: z.array(z.string()).describe('Database connection names flows can use'),
            secrets: z.array(z.string()).describe('Names of the secrets it needs; never their values'),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ project }) =>
      attempt(async () => {
        const { environments } = await api.get<{ environments: ApiEnvironment[] }>(`/projects/${seg(project)}/environments`);
        const list = environments.map((e) => ({
          name: e.name,
          sections: SECTIONS.filter((s) => e[s] !== undefined && e[s] !== null),
          databases: Object.keys((e['databases'] as Record<string, unknown> | undefined) ?? {}),
          secrets: e.secrets,
        }));
        return answer(`${count(list.length, 'environment')} in ${project}${list.length ? `: ${list.map((e) => e.name).join(', ')}` : ''}.`, { project, environments: list });
      }),
  );

  server.registerTool(
    'list_flows',
    {
      title: 'List flows (tests)',
      description: `Lists a project's flows: each test file with its name, tags, channels (api, db, web, ussd, sms and so on), step count, dataset rows and validation issues. Filter by tags like cw list. ${DATA_NOTE}`,
      inputSchema: z.object({ project: ProjectArg, tags: TagsArg, excludeTags: TagsArg.describe('Leave out flows with any of these tags') }),
      outputSchema: z.object({ project: z.string(), flows: z.array(FlowEntry) }),
      annotations: READ_ONLY,
    },
    async ({ project, tags, excludeTags }) =>
      attempt(async () => {
        const { flows } = await api.get<{ flows: ApiListing[] }>(`/projects/${seg(project)}/flows`, { tags, excludeTags });
        const list = flows.map(entryOf);
        const broken = list.filter((f) => !f.runnable).length;
        return answer(`${count(list.length, 'flow')} in ${project}${broken ? ` (${broken} with errors that stop it running)` : ''}.`, { project, flows: list });
      }),
  );

  server.registerTool(
    'read_flow',
    {
      title: 'Read a flow',
      description: `Reads one flow file: its YAML text, an outline of its steps (id, name, channel, line) and its validation issues. ${DATA_NOTE}`,
      inputSchema: z.object({ project: ProjectArg, file: FileArg }),
      outputSchema: z.object({
        project: z.string(),
        file: z.string(),
        flow: FlowEntry,
        description: z.string().nullable(),
        requirement: z.string().nullable().describe('The requirement the flow covers, such as JIRA:PAY-412'),
        outline: z.array(OutlineStep),
        content: z.string().describe('The YAML text of the file'),
      }),
      annotations: READ_ONLY,
    },
    async ({ project, file }) =>
      attempt(async () => {
        const src = await api.get<{
          file: string;
          content: string;
          listing: ApiListing;
          description: string | null;
          requirement: string | null;
          outline: ApiOutlineStep[];
        }>(`/projects/${seg(project)}/flows/source`, { file });
        const flow = entryOf(src.listing);
        const data = {
          project,
          file: src.file,
          flow,
          description: src.description === null ? null : cut(src.description),
          requirement: src.requirement === null ? null : cut(src.requirement, 500),
          outline: src.outline.map(outlineOf),
          content: cut(src.content, MAX_FLOW_CHARS),
        };
        return answer(`${src.file}: ${flow.name ?? 'cannot run'}, ${count(src.outline.length, 'step')}, ${count(flow.issues.length, 'issue')}.`, data);
      }),
  );

  server.registerTool(
    'validate_flow',
    {
      title: 'Check a flow',
      description: `Checks flow YAML without saving it, as if it were the file at \`file\` in the project (so datasets next to that file are found). Answers whether it is valid, and each error and warning with its line. Use it after writing or changing a flow. ${DATA_NOTE}`,
      inputSchema: z.object({
        project: ProjectArg,
        file: FileArg,
        content: z.string().max(1_048_576, 'flows are at most 1 MB').describe('The YAML text of the flow'),
      }),
      outputSchema: z.object({
        project: z.string(),
        file: z.string(),
        valid: z.boolean().describe('True when there are no errors; warnings are allowed'),
        errors: z.number().int(),
        warnings: z.number().int(),
        issues: z.array(Issue),
        outline: z.array(OutlineStep),
      }),
      annotations: READ_ONLY,
    },
    async ({ project, file, content }) =>
      attempt(async () => {
        const v = await api.post<{ file: string; valid: boolean; errors: number; warnings: number; listing: ApiListing; outline: ApiOutlineStep[] }>(
          `/projects/${seg(project)}/flows/validate`,
          { file, content },
        );
        const data = {
          project,
          file: v.file,
          valid: v.valid,
          errors: v.errors,
          warnings: v.warnings,
          issues: v.listing.issues.map(issueOf),
          outline: v.outline.map(outlineOf),
        };
        const summary = v.valid
          ? `${v.file} is valid${v.warnings ? ` (${count(v.warnings, 'warning')})` : ''}.`
          : `${v.file} has ${count(v.errors, 'error')}${v.warnings ? ` and ${count(v.warnings, 'warning')}` : ''}.`;
        return answer(summary, data);
      }),
  );
}
