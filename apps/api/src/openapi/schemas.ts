/**
 * Response shapes, as zod schemas. They are published in /openapi.json and checked against real responses in
 * openapi.integration.test.ts, so the document cannot drift from what the API returns.
 */
import { z } from 'zod';
import { ACTIONS } from '../auth/permissions.js';
import { ROLES, RUN_STATUSES, STEP_STATUSES, PHASES } from '../db/types.js';

const Timestamp = z.iso.datetime({ offset: true }).describe('ISO 8601 date and time');
const Id = z.uuid();

export const ErrorResponse = z
  .strictObject({
    error: z.strictObject({
      code: z.string().describe('Stable machine-readable code, for example project_not_found'),
      message: z.string().describe('What went wrong and how to fix it, in plain words'),
      details: z.record(z.string(), z.unknown()).optional().describe('For invalid requests: issues, a list of { field, message }'),
    }),
  });

export const HealthResponse = z
  .strictObject({
    status: z.enum(['ok', 'unavailable']),
    service: z.literal('chainwright-api'),
    database: z.enum(['ok', 'unreachable']),
    message: z.string().optional(),
  });

const ProjectRef = z.strictObject({ id: Id, slug: z.string() });

export const Token = z
  .strictObject({
    id: Id,
    name: z.string(),
    role: z.enum(ROLES),
    project: ProjectRef.nullable().describe('Null: the token works for every project'),
    prefix: z.string().describe('First characters of the token, to tell tokens apart'),
    createdBy: z.string(),
    createdAt: Timestamp,
    expiresAt: Timestamp.nullable(),
    lastUsedAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
  });

export const Me = z.strictObject({
  kind: z.enum(['token', 'bootstrap', 'user']).describe('An API token, the bootstrap token, or a person signed in through Keycloak'),
  actor: z.string().describe('How the audit log names the caller, for example user:alice'),
  name: z.string().nullable().describe("A signed-in person's display name"),
  role: z.enum(ROLES),
  projectId: Id.nullable().describe('Null: every project'),
  project: ProjectRef.nullable().describe('The project `role` and `can` are for, when `?project=` asked about one'),
  can: z
    .strictObject(Object.fromEntries(Object.keys(ACTIONS).map((a) => [a, z.boolean()])) as Record<keyof typeof ACTIONS, z.ZodBoolean>)
    .describe('Each action that needs more than the viewer role, and whether the caller may take it'),
});

export const Person = z.strictObject({
  username: z.string().describe('Keycloak username, lowercase'),
  role: z.enum(ROLES).describe("The person's role inside this project, in place of their Keycloak role"),
  grantedBy: z.string().describe('Who gave or last changed the role, as the audit log names them'),
  grantedAt: Timestamp,
});
export const PeopleList = z.strictObject({ people: z.array(Person) });
export const DirectoryGroup = z.strictObject({
  id: Id.describe('The SCIM id'),
  displayName: z.string().describe("The group's name in the directory"),
  members: z.number().int().describe('People in the group who have not been removed'),
});
export const DirectoryGroupList = z.strictObject({ groups: z.array(DirectoryGroup) });
export const GroupRole = z.strictObject({
  group: z.strictObject({ id: Id, displayName: z.string() }),
  role: z.enum(ROLES).describe('The role everyone in the group has inside this project, unless they have a role of their own here'),
  members: z.number().int(),
  grantedBy: z.string().describe('Who gave or last changed the role, as the audit log names them'),
  grantedAt: Timestamp,
});
export const GroupRoleList = z.strictObject({ groups: z.array(GroupRole) });
const Hash = z.string().regex(/^[0-9a-f]{64}$/).describe('A SHA-256 hash, as 64 hex characters');
export const AuditReport = z.strictObject({
  ok: z.boolean().describe('Every entry fits the chain (and the checkpoint, if given)'),
  entries: z.number().int().describe('Entries checked; the check stops at the first that does not fit'),
  head: z
    .strictObject({ id: z.string(), at: Timestamp, hash: Hash })
    .nullable()
    .describe('The last entry that fits. Record its id and hash elsewhere, and pass them as checkpoint later'),
  problem: z
    .strictObject({
      id: z.string().describe('The first entry that does not fit'),
      kind: z.enum(['changed', 'removed_or_reordered', 'checkpoint']),
      message: z.string(),
    })
    .nullable(),
});

export const CreatedToken = Token.extend({ token: z.string().describe('The token itself. Shown only in this response') });
export const TokenList = z.strictObject({ tokens: z.array(Token) });

export const Repository = z.strictObject({
  provider: z.enum(['github', 'gitlab', 'bitbucket', 'azure-repos']).describe('The Git host (ADR 0072 to ADR 0075)'),
  owner: z.string(),
  repo: z.string(),
  branch: z.string(),
  path: z.string().describe("The flows folder inside the repository; '' is its top"),
  commit: z.string().describe('The commit the flows come from'),
  syncedAt: Timestamp.nullable(),
  syncError: z.string().nullable().describe('Why the last pull failed; the flows still come from `commit`'),
  checks: z
    .strictObject({
      environment: z.string().nullable(),
      paths: z.array(z.string()),
      tags: z.array(z.string()),
      excludeTags: z.array(z.string()),
      failFast: z.boolean(),
      parallelFlows: z.number().int().optional().describe('How many flows run at the same time (ADR 0036); missing means 1'),
    })
    .nullable()
    .describe('What runs on pull requests into `branch` (ADR 0032); null when pull request checks are off'),
});

export const WebhookAnswer = z.strictObject({
  event: z.string().describe('The event GitHub sent, for example pull_request'),
  deliveryId: z.string().nullable(),
  message: z.string().optional().describe('Why nothing was looked at'),
  results: z.array(
    z.strictObject({
      project: z.string(),
      action: z.enum(['run', 'pull', 'ignore']).describe('run: the checks start on the pull request commit; pull: the branch is pulled; ignore: see reason'),
      reason: z.string().optional(),
    }),
  ),
});

export const Project = z.strictObject({
  id: Id,
  slug: z.string(),
  name: z.string(),
  flowsPath: z.string(),
  repository: Repository.nullable().describe('The repository the flows come from instead of flowsPath (ADR 0030)'),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export const ProjectList = z.strictObject({ projects: z.array(Project) });

const Section = z.record(z.string(), z.unknown());
export const Environment = z
  .strictObject({
    id: Id,
    name: z.string(),
    env: Section.optional(),
    data: Section.optional(),
    databases: Section.optional(),
    web: Section.optional(),
    secrets: z.array(z.string()).describe('Names of the secrets the environment needs. Values are never stored'),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  });
export const EnvironmentList = z.strictObject({ environments: z.array(Environment) });

const DataSetFields = {
  id: Id,
  name: z.string(),
  rowCount: z.number().int(),
  columns: z.array(z.string()).describe('Every column, in first-seen order'),
  secrets: z.array(z.string()).describe('Secrets the rows refer to with secret:<name>. Values are never stored'),
  hash: z.string().describe("sha256 of the rows; runs record it in selection.dataSets"),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  leased: z.number().int().describe('Rows leased now by flows that use the data set as a pool (data: { pool: name })'),
};
export const DataSetSummary = z.strictObject(DataSetFields);
export const DataSet = z.strictObject({ ...DataSetFields, rows: z.array(z.record(z.string(), z.unknown())) });
export const DataSetList = z.strictObject({ dataSets: z.array(DataSetSummary) });
export const PoolLease = z.strictObject({
  id: Id,
  rowKey: z.string().describe('The row\'s _key, or its position when it has none'),
  rowLabel: z.string(),
  runId: Id,
  flowFile: z.string(),
  leasedAt: Timestamp,
  expiresAt: Timestamp.describe('Renewed every minute while the flow runs; after this time another run may take the row'),
  expired: z.boolean(),
});
export const PoolLeaseList = z.strictObject({ leases: z.array(PoolLease) });

const Issue = z.strictObject({ level: z.enum(['error', 'warning']), path: z.string(), message: z.string(), line: z.number().int().nullable() });
export const FlowListing = z
  .union([
    z.strictObject({
      file: z.string(),
      id: z.string(),
      name: z.string(),
      tags: z.array(z.string()),
      channels: z.array(z.string()),
      steps: z.number().int(),
      rows: z.number().int().nullable(),
      issues: z.array(Issue),
    }),
    z.strictObject({ file: z.string(), invalid: z.string().describe('The first error'), issues: z.array(Issue) }),
  ]);
export const FlowList = z.strictObject({ flows: z.array(FlowListing) });
export const AuthorOutcome = z.strictObject({
  source: z.string().describe('The flow text with every accepted proposal written in; not saved'),
  changed: z.boolean(),
  model: z.string(),
  results: z.array(
    z.strictObject({
      id: z.string(),
      phase: z.enum(['setup', 'steps', 'teardown']),
      status: z.enum(['compiled', 'needs_info', 'failed']),
      yaml: z.string().optional().describe('The step as written into the source (compiled only)'),
      questions: z.array(z.string()),
      notes: z.string(),
      confidence: z.number().optional(),
      model: z.string().optional(),
      attempts: z.number().int(),
      errors: z.array(z.string()),
      warnings: z.array(z.string()),
      grounding: z.string().optional().describe('With explore: which page a web step was written against, or why it had none'),
    }),
  ),
});
const PullRequestRef = z.strictObject({
  number: z.number().int(),
  url: z.string().describe('The pull request on GitHub'),
  branch: z.string().describe('The branch the change is committed to'),
  base: z.string().describe('The branch it merges into'),
});

export const FlowSource = z.strictObject({
  file: z.string().describe('Path inside the project folder, with forward slashes'),
  content: z.string().describe('The file as it is on disk, or in your open pull request with version=mine'),
  hash: z.string().describe('SHA-256 of the content; send it back when saving'),
  listing: FlowListing,
  description: z.string().nullable(),
  requirement: z.string().nullable().describe('The requirement the flow covers, such as JIRA:PAY-412'),
  outline: z.array(
    z.strictObject({
      phase: z.enum(['setup', 'steps', 'teardown']),
      id: z.string(),
      name: z.string().nullable(),
      channel: z.string().nullable(),
      intent: z.string().nullable(),
      line: z.number().int().nullable().describe('1-based line where the step starts'),
    }),
  ),
  pullRequest: PullRequestRef.nullable().optional().describe('With version=mine: your open pull request the content comes from, or null when you have none (ADR 0031)'),
});

/** POST .../flows/validate: a draft checked as if saved, nothing stored (ADR 0046). */
const TemplateParameter = z.strictObject({
  name: z.string(),
  description: z.string(),
  type: z.enum(['text', 'number']),
  default: z.union([z.string(), z.number()]).optional(),
  choices: z.array(z.union([z.string(), z.number()])).optional(),
  example: z.union([z.string(), z.number()]).optional(),
});
export const TemplateList = z.strictObject({
  templates: z.array(
    z.strictObject({
      name: z.string(),
      title: z.string(),
      description: z.string(),
      parameters: z.array(TemplateParameter),
      origin: z.enum(['project', 'chainwright']).describe("project: in the project's templates/ folder; chainwright: one of Chainwright's own"),
    }),
  ),
  broken: z.array(z.strictObject({ name: z.string(), origin: z.enum(['project', 'chainwright']), issues: z.array(z.strictObject({ level: z.enum(['error', 'warning']), path: z.string(), message: z.string(), line: z.number().int().optional() })) })),
});
export const TemplateFlow = z.strictObject({
  template: z.string(),
  file: z.string().describe('A file name for it: <template>.flow.yaml'),
  content: z.string().describe('The flow text, to save with PUT .../flows/source'),
});

export const FlowValidation = z.strictObject({
  file: z.string().describe('Path inside the project folder, with forward slashes'),
  valid: z.boolean().describe('True when there are no errors; warnings are allowed'),
  errors: z.number().int(),
  warnings: z.number().int(),
  listing: FlowListing,
  outline: FlowSource.shape.outline,
});

/** A save of a project linked to GitHub: a commit on your branch and its pull request (ADR 0031). */
export const PullRequestSave = z.strictObject({
  file: z.string(),
  content: z.string(),
  hash: z.string().describe('SHA-256 of the saved content; send it back with the next save'),
  commit: z.string().describe('The commit the save made on the branch'),
  pullRequest: PullRequestRef.extend({
    opened: z.boolean().describe('True when this save opened the pull request; false when it added a commit to your open one'),
    labels: z.array(z.string()).describe('Labels this save added: chainwright on a new pull request, ai-authored when the AI Author wrote steps'),
  }),
});

export const Run = z
  .strictObject({
    id: Id,
    project: ProjectRef,
    environment: z.string().nullable(),
    status: z.enum(RUN_STATUSES),
    selection: z.record(z.string(), z.unknown()).describe('paths, tags, excludeTags, row, failFast and parallelFlows as requested'),
    trigger: z.string().describe('api, mcp for runs started through the MCP server, schedule for runs a schedule started, or pull_request for pull request checks'),
    scheduleId: Id.nullable().describe('The schedule that started the run'),
    pullRequest: z
      .strictObject({
        provider: z.enum(['github', 'gitlab', 'bitbucket', 'azure-repos']).describe('The Git host; github for runs from before GitLab was supported'),
        repository: z.string(),
        number: z.number().int(),
        title: z.string(),
        url: z.string(),
        commit: z.string().describe('The pull request commit the run tested'),
        author: z.string().nullable(),
      })
      .nullable()
      .describe('The pull request a pull request check ran for'),
    createdBy: z.string(),
    queuedAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    message: z.string().nullable().describe('Why the run ended in error'),
    summary: z.record(z.string(), z.unknown()).nullable().describe('Counts, flows, rows, problems and files not run, once finished'),
  });

export const Evidence = z
  .looseObject({
    kind: z.enum(['request', 'response', 'transcript', 'query', 'message', 'log', 'screenshot', 'video', 'trace']),
    label: z.string(),
    content: z.string().describe('Text, masked. Empty for files kept in evidence storage'),
    contentType: z.string().optional(),
    omitted: z.string().optional().describe('Why a file is not available'),
    artifact: z
      .strictObject({ key: z.string(), bytes: z.number().int() })
      .optional()
      .describe('A screenshot, transcript, browser video or Playwright trace kept in evidence storage (CW_ARTIFACTS_*)'),
    download: z
      .strictObject({ url: z.string().describe('Signed link; works without a token until it expires'), expiresAt: Timestamp })
      .nullable()
      .optional()
      .describe('A short-lived download link for the file; null when this API has no evidence storage settings'),
  })
  .describe('One piece of evidence: a request, response, query, transcript, log, screenshot, browser video or Playwright trace');

const Target = z
  .union([z.string(), z.record(z.string(), z.unknown())])
  .describe('A web target as written in flows, such as { role: button, name: Log in }');

export const HealResult = z
  .strictObject({
    action: z.number().int().describe("The action's place in the step's actions, counting from 0"),
    from: Target.describe('The target that found nothing'),
    candidate: z
      .strictObject({
        target: Target.describe('A target that finds only the likely element'),
        description: z.string(),
        score: z.number().min(0).max(1),
        evidence: z.array(z.string()).describe('What matched and what did not'),
      })
      .optional()
      .describe('The element the step most likely means now, when one is a clear winner'),
    best: z.array(z.strictObject({ description: z.string(), score: z.number() })).describe('The best three elements compared'),
    reason: z.string().optional().describe('Why there is no candidate'),
    used: z.boolean().optional().describe('heal: use. The action was tried on the candidate and worked; a passed step with it is healed'),
    carried: z.boolean().optional().describe('heal: use. An earlier step of this flow run healed the same target, and this action used its new target'),
  })
  .describe('What healing found when a web action could not find its element (ADR 0048)');

export const Step = z
  .strictObject({
    position: z.number().int(),
    file: z.string().nullable(),
    flowId: z.string(),
    row: z.number().int().nullable(),
    rowLabel: z.string().nullable(),
    phase: z.enum(PHASES),
    stepId: z.string(),
    label: z.string().nullable(),
    channel: z.string(),
    status: z.enum(STEP_STATUSES),
    attempts: z.number().int(),
    startedAt: Timestamp.nullable(),
    durationMs: z.number().int(),
    message: z.string().nullable(),
    assertions: z.array(z.unknown()),
    extracted: z.record(z.string(), z.unknown()),
    evidence: z.array(Evidence).describe('Requests, responses, queries, transcripts and screenshots; secret values masked'),
    heal: HealResult.nullable().describe('What healing found when a web action could not find its element (ADR 0048); null when it did not look'),
    visual: z
      .strictObject({
        name: z.string(),
        variant: z.string().describe('The browser'),
        outcome: z.enum(['missing', 'changed']),
        ratio: z.number().nullable(),
      })
      .nullable()
      .describe('The visual check that failed the step (ADR 0057): its screenshot has a review. Null otherwise'),
  });

export const RunDefect = z.strictObject({
  test: z.string().describe('The failing test file (or flow id)'),
  state: z.enum(['filing', 'filed', 'failed']),
  issueKey: z.string().nullable(),
  url: z.string().nullable(),
  commented: z.boolean().describe('True when the failure was added as a comment to the open issue for the test'),
  error: z.string().nullable().describe('Why it is not filed yet, or why it was given up'),
});

export const RunTestRail = z
  .strictObject({
    state: z.enum(['sending', 'sent', 'failed']),
    testRunId: z.number().int().nullable(),
    url: z.string().nullable().describe('The test run in TestRail'),
    results: z.number().int().describe('How many results were sent'),
    error: z.string().nullable().describe('Why they are not sent yet, or why they were given up'),
  })
  .describe('The TestRail test run a run sent its results to (ADR 0053)');

export const RunZephyr = z
  .strictObject({
    state: z.enum(['sending', 'sent', 'failed']),
    cycleKey: z.string().nullable().describe('The test cycle, such as PAY-R12'),
    url: z.string().nullable().describe('The test cycle in Jira; null when the link names no Jira site'),
    results: z.number().int().describe('How many executions were sent'),
    error: z.string().nullable().describe('Why they are not sent yet, or why they were given up'),
  })
  .describe('The Zephyr Scale test cycle a run sent its results to (ADR 0054)');

export const RunXray = z
  .strictObject({
    state: z.enum(['sending', 'sent', 'failed']),
    executionKey: z.string().nullable().describe('The test execution, such as PAY-101'),
    url: z.string().nullable().describe('The test execution in Jira; null when the link names no Jira site'),
    results: z.number().int().describe('How many test results were sent'),
    error: z.string().nullable().describe('Why they are not sent yet, or why they were given up'),
  })
  .describe('The Xray test execution a run sent its results to (ADR 0055)');

export const Recording = z
  .strictObject({
    file: z.string().nullable(),
    flowId: z.string(),
    row: z.number().int().nullable(),
    rowLabel: z.string().nullable(),
    evidence: z.array(Evidence).describe('Browser videos (WebM) and Playwright traces (zip); never masked, so traces hold typed secrets'),
  })
  .describe('What a flow run (or one data row) recorded in the browser, when its environment sets web.video or web.trace (ADR 0038)');

/** The triage of one failing test (build plan 12.5, ADR 0048 section 6). */
export const Triage = z.strictObject({
  test: z.string().describe('The flow file, or the flow id when the flow has no file'),
  stepId: z.string().describe('The first failing step'),
  category: z.enum(['product_bug', 'test_needs_update', 'environment', 'flaky']).nullable().describe('Null when nothing classified the failure'),
  confidence: z.number().nullable().describe('From 0 to 1; 0.9 for a rule'),
  summary: z.string().describe('One plain sentence'),
  evidence: z.array(z.string()),
  nextStep: z.string().nullable().describe('What to do next'),
  source: z.enum(['rule', 'model', 'none']),
  rule: z.string().nullable().describe('The rule that classified it: unreachable, gateway_status, heal_candidate or flaky_history'),
});

export const RunDetail = Run.extend({
  steps: z.array(Step),
  recordings: z.array(Recording).describe('Browser videos and traces, one entry per flow run or data row that kept some'),
  defects: z.array(RunDefect).describe('Jira issues filed for failing tests (ADR 0033)'),
  testRail: RunTestRail.nullable().describe('Null when the project is not linked to TestRail or no test of the run is mapped to a case'),
  zephyr: RunZephyr.nullable().describe('Null when the project is not linked to Zephyr Scale or no test of the run is mapped to a test case'),
  xray: RunXray.nullable().describe('Null when the project is not linked to Xray or no test of the run is mapped to an Xray test'),
  triage: z
    .array(Triage)
    .nullable()
    .describe('What each failing test\'s failure most likely is (ADR 0048 section 6); null until the run has been triaged, empty when nothing failed'),
});

export const Jira = z.strictObject({
  site: z.string(),
  projectKey: z.string(),
  issueType: z.string(),
  email: z.string(),
  tokenSecret: z.string().describe('The name of the secret with the API token; never the token'),
  labels: z.array(z.string()),
  since: Timestamp.describe('Failed runs that finished from this time on are filed'),
});
export const TestRail = z.strictObject({
  site: z.string(),
  email: z.string(),
  keySecret: z.string().describe('The name of the secret with the API key; never the key'),
  projectId: z.number().int(),
  suiteId: z.number().int().nullable(),
  cases: z.record(z.string(), z.number().int()).describe('Flow files or ids and their case ids, besides each flow\'s requirement: TestRail:C12'),
  since: Timestamp.describe('Runs that finished from this time on are sent'),
});
export const Zephyr = z.strictObject({
  apiUrl: z.string(),
  tokenSecret: z.string().describe('The name of the secret with the API access token; never the token'),
  projectKey: z.string(),
  jiraSite: z.string().nullable(),
  cases: z.record(z.string(), z.string()).describe('Flow files or ids and their test cases, besides each flow\'s requirement: Zephyr:PAY-T12'),
  since: Timestamp.describe('Runs that finished from this time on are sent'),
});
export const Xray = z.strictObject({
  apiUrl: z.string(),
  clientIdSecret: z.string().describe("The name of the secret with the API key's client id; never the value"),
  clientSecretSecret: z.string().describe("The name of the secret with the API key's client secret; never the value"),
  projectKey: z.string(),
  jiraSite: z.string().nullable(),
  cases: z.record(z.string(), z.string()).describe('Flow files or ids and their Xray tests, besides each flow\'s requirement: Xray:PAY-12'),
  since: Timestamp.describe('Runs that finished from this time on are sent'),
});
export const Notifications = z.strictObject({
  channels: z.array(
    z.union([
      z.strictObject({ name: z.string(), type: z.literal('slack'), webhookSecret: z.string().describe("The name of the secret with the incoming webhook's URL; never the URL") }),
      z.strictObject({ name: z.string(), type: z.literal('slack'), tokenSecret: z.string().describe('The name of the secret with the bot token; never the token'), channel: z.string() }),
      z.strictObject({ name: z.string(), type: z.literal('teams'), webhookSecret: z.string().describe("The name of the secret with the workflow webhook's URL; never the URL") }),
    ]),
  ),
  rules: z.array(z.strictObject({ channel: z.string(), when: z.enum(['failure', 'recovery', 'every_run']), environments: z.array(z.string()).describe('Empty for every run') })),
  since: Timestamp.describe('Runs that finished from this time on are posted'),
});
export const TestMessage = z.strictObject({ channel: z.string(), sent: z.literal(true) });
export const RunList = z.strictObject({ runs: z.array(Run), next: Id.nullable().describe('Pass as before= to get the next page') });

const ProcessResult = z.strictObject({ status: z.enum(['passed', 'failed', 'incomplete']), runId: Id, at: Timestamp });
const Process = z.strictObject({
  file: z.string(),
  flowId: z.string(),
  name: z.string().describe("The flow's name in its latest result"),
  folder: z.string().describe('The folder the flow file is in; empty for the top folder'),
  results: z.number().int().describe('Results in the window, one per run the flow was part of'),
  passed: z.number().int(),
  passRate: z.number().describe('passed / results, 0 to 1'),
  last: ProcessResult,
  lastPassedAt: Timestamp.nullable(),
  history: z.array(ProcessResult).describe('Up to ten latest results, newest first'),
});

export const Dashboard = z
  .strictObject({
    days: z.number().int(),
    since: Timestamp,
    limited: z.boolean().describe('The window has more than 500 runs; the oldest are left out'),
    runs: z.strictObject({
      total: z.number().int(),
      byStatus: z.record(z.enum(RUN_STATUSES), z.number().int()),
      passRate: z.number().nullable().describe('Passed runs out of finished ones, cancelled left out; null when none finished'),
    }),
    recent: z.array(Run).describe('Up to eight newest runs'),
    processes: z.array(Process).describe('Every flow (business process) that ran in the window, by folder then name'),
    failing: z
      .array(
        Process.extend({
          failedStep: z.strictObject({ stepId: z.string(), label: z.string().nullable(), message: z.string().nullable() }).nullable().describe('The first step that failed in its latest run'),
        }),
      )
      .describe('Flows whose latest result is failed or incomplete, most recent first'),
  })
  .describe('Recent runs, pass rate by business process and failing flows');

const DayTrend = z.strictObject({
  day: z.string().describe('YYYY-MM-DD, UTC'),
  results: z.number().int(),
  passed: z.number().int(),
  passRate: z.number(),
  medianMs: z.number(),
  p95Ms: z.number(),
});
const DurationTrend = z.strictObject({ median: z.number(), p95: z.number() }).describe('Milliseconds');

export const Flakiness = z
  .strictObject({
    flaky: z.boolean(),
    score: z.number().describe('0 to 1: the share of commits run more than once with mixed results, or of results unlike both neighbours'),
    basis: z.enum(['commit', 'sequence']).nullable().describe('commit when runs record commits, sequence when they do not; null with too few results'),
    commits: z.array(z.strictObject({ commit: z.string(), passed: z.number().int(), failed: z.number().int(), runIds: z.array(Id) })).describe('Commits it both passed and failed on, newest first, at most five'),
    flips: z.number().int().describe('Results unlike the ones just before and after them (sequence basis)'),
  })
  .describe('Flaky: passed and failed on one commit; without commits, two or more results unlike both neighbours. Data rows are judged apart');

export const Trends = z
  .strictObject({
    days: z.number().int(),
    environment: z.string().nullable(),
    environments: z.array(z.string()).describe('Environments with results in the window'),
    tests: z
      .array(
        z.strictObject({
          test: z.string().describe('The flow file, or the flow id when it has none'),
          flowId: z.string(),
          results: z.number().int().describe('Results in the window, one per run and data row; skipped ones left out'),
          passed: z.number().int(),
          failed: z.number().int().describe('Failed or errored'),
          passRate: z.number(),
          durationMs: DurationTrend,
          last: z.strictObject({ status: z.enum(['passed', 'failed']), at: Timestamp, runId: Id }),
          recent: z.array(z.strictObject({ status: z.enum(['passed', 'failed']), at: Timestamp, runId: Id, row: z.number().int().describe('The data row; 0 without rows') })).describe('The newest results, up to ten, newest first'),
          daily: z.array(DayTrend).describe('Oldest first, days with results only'),
          flakiness: Flakiness,
        }),
      )
      .describe('Flaky tests first, then by pass rate, lowest first'),
  })
  .describe("Each test's pass rate and duration over time, and whether it is flaky");

export const StepTrends = z
  .strictObject({
    test: z.string(),
    days: z.number().int(),
    environment: z.string().nullable(),
    steps: z.array(
      z.strictObject({
        stepId: z.string(),
        channel: z.string(),
        position: z.number().int(),
        results: z.number().int(),
        passed: z.number().int(),
        failed: z.number().int(),
        passRate: z.number(),
        durationMs: DurationTrend,
        daily: z.array(DayTrend),
      }),
    ),
  })
  .describe("A test's steps in order, with their pass rates and durations over time");

export const Schedule = z
  .strictObject({
    id: Id,
    name: z.string(),
    project: ProjectRef,
    cron: z.string().describe('Five fields: minute, hour, day of month, month, day of week'),
    timezone: z.string().describe('IANA time zone the cron expression is read in'),
    environment: z.string().nullable(),
    selection: z.strictObject({
      paths: z.array(z.string()),
      tags: z.array(z.string()),
      excludeTags: z.array(z.string()),
      failFast: z.boolean(),
      parallelFlows: z.number().int(),
      heal: z.enum(['off', 'suggest', 'use']).nullable().describe("The run option heal its runs use (ADR 0048); null means each environment's web.heal"),
    }),
    paused: z.boolean(),
    createdBy: z.string(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    nextRuns: z.array(Timestamp).nullable().describe('The next times it fires; null when Temporal cannot be asked'),
    lastRun: z.strictObject({ id: Id, status: z.enum(RUN_STATUSES), queuedAt: Timestamp }).nullable().describe('The newest run it started'),
  });
export const ScheduleList = z.strictObject({ schedules: z.array(Schedule) });

export const HealProposal = z
  .strictObject({
    id: Id,
    file: z.string().describe('The flow file, relative to the project'),
    stepId: z.string(),
    action: z.number().int().describe("The action's place in the step's actions, counting from 0"),
    from: Target.describe('The target the flow file has, which found nothing'),
    to: Target.describe('The proposed target, which found only the likely element'),
    description: z.string().describe('The likely element in words, such as button "Sign in"'),
    score: z.number().min(0).max(1),
    evidence: z.array(z.string()).describe('What matched and what did not'),
    best: z.array(z.strictObject({ description: z.string(), score: z.number() })).describe('The best three elements compared'),
    status: z.enum(['proposed', 'accepted', 'rejected', 'stale']),
    seen: z.number().int().describe('How many runs found it while it was open'),
    firstRunId: Id.nullable(),
    lastRunId: Id.nullable(),
    beforePicture: z.string().nullable().describe('A PNG of the element from its last passing run, base64'),
    after: Evidence.nullable().describe('The failing page with the likely element outlined, with a download link when stored'),
    decidedBy: z.string().nullable(),
    decidedAt: Timestamp.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .describe('A fix self-healing proposed for one action of a step (ADR 0048)');

export const HealProposalList = z.strictObject({ proposals: z.array(HealProposal) });

/** A failed visual check for review (build plan 16.1b, ADR 0057). */
export const ScreenshotReview = z
  .strictObject({
    id: z.string(),
    file: z.string(),
    flowId: z.string(),
    stepId: z.string(),
    name: z.string().describe('The screenshot name in expect: { screenshot }'),
    browser: z.string().describe('The browser it was taken in, such as chromium'),
    outcome: z.enum(['missing', 'changed']).describe('missing: there was no baseline; changed: the screenshot differs from it'),
    ratio: z.number().nullable().describe('The share of pixels that differ, from 0 to 1; null when there was no baseline'),
    status: z.enum(['open', 'approved', 'dismissed']),
    seen: z.number().int().describe('How many runs failed this way while it was open'),
    firstRunId: z.string().nullable(),
    lastRunId: z.string().nullable(),
    pictures: z.strictObject({
      screenshot: z.string().describe('The new screenshot, PNG as base64'),
      baseline: z.string().nullable().describe('The baseline it was compared with'),
      difference: z.string().nullable().describe('The baseline faded, with the changed pixels in red'),
    }),
    decidedBy: z.string().nullable(),
    decidedAt: Timestamp.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .describe('A visual check that failed, waiting for a decision: approving makes its screenshot the baseline');
export const ScreenshotReviewList = z.strictObject({ reviews: z.array(ScreenshotReview) });

/** A recording session in the API's browser (build plan 17.2, ADR 0060). */
export const RecordingSession = z.strictObject({
  id: z.string(),
  environment: z.string(),
  url: z.string().describe('The address the page is on now'),
  width: z.number().int().describe('The page picture in CSS pixels; clicks use these coordinates'),
  height: z.number().int(),
  lines: z.array(z.string()).describe('The recorded actions so far as YAML lines, starting with the goto'),
  actions: z.array(z.record(z.string(), z.unknown())),
  secrets: z.array(z.string()).describe('Secret names used for typed values that looked like secrets; the values are not kept'),
  startedAt: Timestamp,
});

/** The flow file with a recorded step, for saving with PUT .../flows/source. */
export const FinishedRecording = z.strictObject({
  file: z.string(),
  content: z.string(),
  hash: z.string().nullable().describe('The hash of the file the step was added to, or null for a new file; pass it to the save'),
  created: z.boolean(),
  stepId: z.string(),
  secrets: z.array(z.string()),
  actions: z.number().int(),
});

/** Accepting a proposed fix (build plan 12.4b): the proposal and where the change went. */
export const AcceptedProposal = z.strictObject({
  proposal: HealProposal,
  change: z.strictObject({
    file: z.string(),
    hash: z.string().describe('SHA-256 of the flow file after the change'),
    commit: z.string().nullable().describe('For a project linked to GitHub, the commit that carries the change; null otherwise'),
    pullRequest: PullRequestRef.extend({ opened: z.boolean().describe('True when accepting opened the pull request; false when it added a commit to your open one') })
      .nullable()
      .describe('For a project linked to GitHub, the pull request with the change (ADR 0031); null when the file was written directly'),
  }),
});
