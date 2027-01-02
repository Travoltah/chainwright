import type { ColumnType, Generated, Insertable, JSONColumnType, Selectable, Updateable } from 'kysely';

/** Timestamps are written as Date or ISO text and read back as Date. */
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;

export const RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'incomplete', 'cancelled', 'error'] as const;
export type RunStatusValue = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = ['passed', 'failed', 'error', 'skipped', 'not_compiled'] as const;
export type StepStatusValue = (typeof STEP_STATUSES)[number];

export const PHASES = ['setup', 'steps', 'teardown'] as const;

/** Roles from the security model, lowest first; each role can do everything the roles before it can. */
export const ROLES = ['viewer', 'runner', 'author', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];

/** The Git hosts a project's repository can be on (ADR 0072, ADR 0073). */
export type GitProvider = 'github' | 'gitlab' | 'bitbucket' | 'azure-repos';

export interface ProjectsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  flows_path: string;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** Set when the project takes its flows from a Git repository (ADR 0030, ADR 0073); all repo_* columns are set together. */
  repo_provider: ColumnType<GitProvider | null, GitProvider | null | undefined, GitProvider | null>;
  repo_owner: ColumnType<string | null, string | null | undefined, string | null>;
  repo_name: ColumnType<string | null, string | null | undefined, string | null>;
  repo_branch: ColumnType<string | null, string | null | undefined, string | null>;
  /** The flows folder inside the repository; '' for its top. */
  repo_path: ColumnType<string | null, string | null | undefined, string | null>;
  repo_installation_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The commit the project's flows come from. */
  repo_commit: ColumnType<string | null, string | null | undefined, string | null>;
  repo_synced_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** Why the last sync failed; null after a sync that worked. */
  repo_sync_error: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * Which tests run on pull requests into the linked branch, and with which environment (slice 5.4, ADR 0032);
   * null when pull request checks are off.
   */
  repo_checks: ColumnType<PullRequestChecks | null, string | null | undefined, string | null>;
  /** Where failed runs file Jira issues (slice 5.5, ADR 0033); null when Jira is not linked. */
  jira: ColumnType<JiraLink | null, string | null | undefined, string | null>;
  /** The project's chat channels and notification rules (build plan 14.1, ADR 0051); null when none are set. */
  notifications: ColumnType<NotificationSettings | null, string | null | undefined, string | null>;
  /** Where finished runs send their results in TestRail (build plan 15.2, ADR 0053); null when TestRail is not linked. */
  testrail: ColumnType<TestRailLink | null, string | null | undefined, string | null>;
  /** Where finished runs send their results in Zephyr Scale (build plan 15.3, ADR 0054); null when not linked. */
  zephyr: ColumnType<ZephyrLink | null, string | null | undefined, string | null>;
  /** Where finished runs send their results in Xray (build plan 15.3b, ADR 0055); null when not linked. */
  xray: ColumnType<XrayLink | null, string | null | undefined, string | null>;
}

/** When a rule posts: every failed run, a passing run after a failed one, or every finished run. */
export const NOTIFY_WHEN = ['failure', 'recovery', 'every_run'] as const;
export type NotifyWhen = (typeof NOTIFY_WHEN)[number];

/**
 * A chat channel a project posts to. Never a secret value: the fields name secrets in the secret store. A Slack
 * channel uses an incoming webhook (`webhookSecret`) or a bot token (`tokenSecret`) with a `channel`; a Teams channel
 * uses a workflow webhook (`webhookSecret`).
 */
export type NotificationChannel =
  | { name: string; type: 'slack'; webhookSecret: string }
  | { name: string; type: 'slack'; tokenSecret: string; channel: string }
  | { name: string; type: 'teams'; webhookSecret: string };

export interface NotificationRule {
  /** The channel's name. */
  channel: string;
  when: NotifyWhen;
  /** Only runs in these environments; empty for every run. */
  environments: string[];
}

/** What `projects.notifications` holds. */
export interface NotificationSettings {
  channels: NotificationChannel[];
  rules: NotificationRule[];
  /** When the settings were first saved: runs that finished earlier post nothing. ISO time. */
  since: string;
}

/** What `projects.jira` holds. `tokenSecret` names a secret in the secret store; the token itself is never here. */
export interface JiraLink {
  site: string;
  projectKey: string;
  issueType: string;
  email: string;
  tokenSecret: string;
  labels: string[];
  /** When Jira was linked: runs that finished earlier are not filed. ISO time. */
  since: string;
}

/** What `projects.testrail` holds. `keySecret` names a secret in the secret store; the API key itself is never here. */
export interface TestRailLink {
  site: string;
  email: string;
  keySecret: string;
  projectId: number;
  /** The suite of the cases, for a project that keeps several suites; otherwise null. */
  suiteId: number | null;
  /** Tests mapped to cases by flow id or file, besides each flow's `requirement: TestRail:C12`. */
  cases: Record<string, number>;
  /** When TestRail was linked: runs that finished earlier are not sent. ISO time. */
  since: string;
}

/** What `projects.zephyr` holds. `tokenSecret` names a secret in the secret store; the token itself is never here. */
export interface ZephyrLink {
  /** Zephyr Scale's API address for the site's region. */
  apiUrl: string;
  tokenSecret: string;
  projectKey: string;
  /** The Jira site, for links to test cycles; null when not given. */
  jiraSite: string | null;
  /** Tests mapped to test cases (PAY-T12) by flow id or file, besides each flow's `requirement: Zephyr:PAY-T12`. */
  cases: Record<string, string>;
  /** When Zephyr Scale was linked: runs that finished earlier are not sent. ISO time. */
  since: string;
}

/** What `projects.xray` holds. The two secret fields name secrets in the secret store; the API key itself is never here. */
export interface XrayLink {
  /** Xray's API address. */
  apiUrl: string;
  clientIdSecret: string;
  clientSecretSecret: string;
  projectKey: string;
  /** The Jira site, for links to test executions; null when not given. */
  jiraSite: string | null;
  /** Tests mapped to Xray tests (PAY-12) by flow id or file, besides each flow's `requirement: Xray:PAY-12`. */
  cases: Record<string, string>;
  /** When Xray was linked: runs that finished earlier are not sent. ISO time. */
  since: string;
}

/** What `projects.repo_checks` holds: the run selection and environment for pull request checks. */
export interface PullRequestChecks {
  environment: string | null;
  paths: string[];
  tags: string[];
  excludeTags: string[];
  failFast: boolean;
  /** How many flows may run at the same time (ADR 0036). Missing in checks stored before it: 1. */
  parallelFlows?: number;
}

export interface EnvironmentsTable {
  id: Generated<string>;
  project_id: string;
  name: string;
  /** The env, data, databases and web sections of an environment file. Never secret values. */
  config: JSONColumnType<Record<string, unknown>>;
  secret_names: ColumnType<string[], string[] | undefined, string[]>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** A data set stored in a project (ADR 0047): rows for `data: { set: name }`, never secret values. */
export interface DataSetsTable {
  id: Generated<string>;
  project_id: string;
  name: string;
  rows: JSONColumnType<Record<string, unknown>[]>;
  /** Every column name, in first-seen order. */
  columns: ColumnType<string[], string[], string[]>;
  row_count: number;
  /** sha256 of the rows as JSON; a run records it, so later changes never change a past run's record. */
  content_hash: string;
  /** The secrets the rows refer to with `secret:<name>`. */
  secret_names: ColumnType<string[], string[] | undefined, string[]>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** A pool row held by one flow run (ADR 0047). Exclusive by project, pool and row key; expired leases may be taken. */
export interface PoolLeasesTable {
  id: Generated<string>;
  project_id: string;
  pool: string;
  /** The row's `_key`, or its 1-based position in the pool. */
  row_key: string;
  row_label: string;
  run_id: string;
  /** The flow file whose run holds the row, named to runs that wait for it. */
  flow_file: string;
  leased_at: ColumnType<Date, Date | string | undefined, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * The latest fingerprint of the element a web action used, from the last run in which its step passed (ADR 0048).
 * One row per project, flow file, step and action.
 */
export interface ElementFingerprintsTable {
  id: Generated<string>;
  project_id: string;
  flow_file: string;
  step_id: string;
  /** The action's place in the step's `actions`, counting from 0. */
  action_index: number;
  /** The engine's `ElementFingerprint` without its picture: masked text, never a field's value. */
  fingerprint: JSONColumnType<Record<string, unknown>>;
  /** A PNG of the element, base64: the "before" picture when a fix is reviewed. */
  picture: string | null;
  /** A pgvector value such as `[0.1,0.2]`, filled the first time a heal needs it. */
  embedding: string | null;
  /** The embedding model that made `embedding`; embeddings are compared only within one model. */
  embedding_model: string | null;
  /** The run that recorded it; null once that run is deleted. */
  run_id: string | null;
  environment: string | null;
  captured_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** A proposed fix from self-healing (build plan 12.4, ADR 0048 section 5). */
export interface HealProposalsTable {
  id: Generated<string>;
  project_id: string;
  flow_file: string;
  step_id: string;
  /** The action's place in the step's `actions`, counting from 0. */
  action_index: number;
  /** The target the flow file has, which found nothing. */
  from_target: ColumnType<unknown, string, string>;
  /** The proposed target, which found only the likely element. */
  to_target: ColumnType<unknown, string, string>;
  /** `to_target` as canonical JSON, so the same fix found again updates this row. */
  to_key: string;
  /** The likely element in words, such as `button "Sign in"`. */
  description: string;
  score: number;
  /** What matched and what did not. */
  evidence: JSONColumnType<string[]>;
  /** The best three elements compared. */
  best: JSONColumnType<{ description: string; score: number }[]>;
  /** A PNG of the element from its last passing run, base64: "before". */
  before_picture: string | null;
  /** The failing page with the candidate outlined, as stored step evidence: "after". */
  after_screenshot: JSONColumnType<Record<string, unknown>> | null;
  status: ColumnType<'proposed' | 'accepted' | 'rejected' | 'stale', 'proposed' | 'accepted' | 'rejected' | 'stale' | undefined>;
  /** How many runs found it while it was open. */
  seen: Generated<number>;
  first_run_id: string | null;
  last_run_id: string | null;
  /** Who accepted or rejected it, as `user:<name>` or `token:<name>`. */
  decided_by: string | null;
  decided_at: Date | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** An approved baseline screenshot of a project (build plan 16.1b, ADR 0057). */
export interface ScreenshotBaselinesTable {
  id: Generated<string>;
  project_id: string;
  flow_file: string;
  flow_id: string;
  /** The screenshot's name in `expect: { screenshot }`. */
  name: string;
  /** The browser it was taken in, such as chromium. */
  variant: string;
  /** The PNG, base64. */
  png: string;
  /** Who approved it, as `user:<name>` or `token:<name>`. */
  approved_by: string;
  approved_at: ColumnType<Date, Date | string | undefined, Date | string>;
  /** The review it was approved from. */
  review_id: string | null;
}

/** A visual check that failed, for review: one per project, flow, screenshot and browser (ADR 0057). */
export interface ScreenshotReviewsTable {
  id: Generated<string>;
  project_id: string;
  flow_file: string;
  flow_id: string;
  step_id: string;
  name: string;
  variant: string;
  /** `missing`: there was no baseline; `changed`: the screenshot differs from it. */
  outcome: 'missing' | 'changed';
  /** The share of pixels that differ; null when there was no baseline. */
  ratio: number | null;
  /** PNGs, base64: the new screenshot, the baseline it was compared with, and the difference image. */
  screenshot: string;
  baseline: string | null;
  difference: string | null;
  status: ColumnType<'open' | 'approved' | 'dismissed', 'open' | 'approved' | 'dismissed' | undefined>;
  /** How many runs failed this way while it was open. */
  seen: Generated<number>;
  first_run_id: string | null;
  last_run_id: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface RunsTable {
  id: Generated<string>;
  project_id: string;
  environment_id: string | null;
  /** Kept so history still says which environment ran after the environment is deleted. */
  environment_name: string | null;
  status: ColumnType<RunStatusValue, RunStatusValue | undefined, RunStatusValue>;
  selection: JSONColumnType<Record<string, unknown>>;
  trigger: string;
  created_by: string;
  queued_at: CreatedAt;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
  summary: JSONColumnType<Record<string, unknown>> | null;
  /** Why a run ended in `error`, in plain words. */
  message: string | null;
  /** JUnit XML for the finished run (secrets masked). */
  junit_xml: string | null;
  /** The environment's sections when the run started, for orchestrated runs. Never secret values. */
  environment_config: JSONColumnType<Record<string, unknown>> | null;
  /** Secret names the environment listed when the run started. */
  secret_names: ColumnType<string[], string[] | undefined, string[]>;
  /** The schedule that started the run (trigger `schedule`); null once the schedule is deleted. */
  schedule_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * Names what started the run when the same event must not start it twice, for example `pr:12:<commit>` for a
   * pull request check; unique within the project.
   */
  trigger_key: ColumnType<string | null, string | null | undefined, string | null>;
  /** About the trigger, for example the pull request (number, title, link, commit) for trigger `pull_request`. */
  trigger_details: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  /** Where the result is reported when the run finishes, for example a GitHub commit status. */
  report_to: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  /** When the result was handed to the outbox for `report_to`. */
  reported_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** When the failed run's Jira defects were handed to the outbox (slice 5.5); null until then, or when none apply. */
  defects_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** When the run's failing tests were triaged (build plan 12.5); null until then. Runs that did not fail get it too. */
  triaged_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** When the finished run's notifications were handed to the outbox (build plan 14.1); null until then. */
  notified_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** When the finished run's results were handed to the outbox for TestRail (build plan 15.2); null until then. */
  testrail_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** When the finished run's results were handed to the outbox for Zephyr Scale (build plan 15.3); null until then. */
  zephyr_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** When the finished run's results were handed to the outbox for Xray (build plan 15.3b); null until then. */
  xray_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** The commit the run's tests came from: the pull request's, or the one a linked project was pulled at (ADR 0064). */
  commit: ColumnType<string | null, string | null | undefined, string | null>;
  /** When the finished run was copied to ClickHouse (build plan 21.1); null until then. */
  trends_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** How many times ClickHouse refused the run's rows; after 5 the run is marked copied anyway. */
  trends_failures: ColumnType<number, number | undefined, number>;
}

export const TRIAGE_CATEGORIES = ['product_bug', 'test_needs_update', 'environment', 'flaky'] as const;
export type TriageCategory = (typeof TRIAGE_CATEGORIES)[number];

/** The triage of one failing test of a run (build plan 12.5, ADR 0048 section 6). */
export interface RunTriageTable {
  id: Generated<string>;
  run_id: string;
  /** The test: its flow file, or its flow id when it has none. */
  test: string;
  /** Its first failing step. */
  step_id: string;
  /** Null when nothing classified it. */
  category: TriageCategory | null;
  confidence: number | null;
  summary: string;
  evidence: JSONColumnType<string[]>;
  next_step: string | null;
  /** `rule`, `model`, or `none` when nothing classified it. */
  source: 'rule' | 'model' | 'none';
  /** The rule that classified it. */
  rule: string | null;
  created_at: CreatedAt;
}

/** A run that starts on a cron schedule (slice 2.8, ADR 0019). The Temporal schedule has the same id. */
export interface SchedulesTable {
  id: Generated<string>;
  project_id: string;
  /** Unique within the project. */
  name: string;
  /** Five fields: minute, hour, day of month, month, day of week. */
  cron: string;
  /** IANA time zone the cron expression is read in. */
  timezone: ColumnType<string, string | undefined, string>;
  /** Looked up by name when the schedule fires; null runs without an environment. */
  environment_name: string | null;
  /** paths, tags, excludeTags, failFast and parallelFlows, as a run request takes them. */
  selection: JSONColumnType<Record<string, unknown>>;
  paused: ColumnType<boolean, boolean | undefined, boolean>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export const FLOW_RUN_STATUSES = ['passed', 'failed', 'incomplete', 'cancelled'] as const;
export type FlowRunStatus = (typeof FLOW_RUN_STATUSES)[number];

/** One flow (or one data row of a flow) in a run: its snapshot and its state between steps (ADR 0017). */
export interface RunFlowsTable {
  id: Generated<string>;
  run_id: string;
  /** Order within the run. */
  position: number;
  file: string;
  /** The parsed flow as it was when the run started. */
  flow: JSONColumnType<Record<string, unknown>>;
  row_number: number | null;
  row_label: string | null;
  row_data: JSONColumnType<Record<string, unknown>> | null;
  /** The engine's RunState: plain JSON, no secret values. */
  state: JSONColumnType<Record<string, unknown>>;
  status: FlowRunStatus | null;
  updated_at: UpdatedAt;
  finished_at: Timestamp | null;
  /** For a run of a pool flow (ADR 0047): the pool it leases a row from. The row columns are set once it has one. */
  pool: JSONColumnType<RunFlowPool> | null;
  /** The pool lease this flow run holds while it runs. */
  lease_id: string | null;
  /** Why the flow run ran no step, such as no free pool row within `wait`. */
  error: string | null;
}

/** The pool of a pool flow's run, as it was when the run started (ADR 0047). */
export interface RunFlowPool {
  name: string;
  /** How long the run waits for a free row, in milliseconds. */
  waitMs: number;
  /** Every row of the pool. */
  rows: Record<string, unknown>[];
  /** Which of the flow's runs this is, and how many there are (`take`). */
  run: number;
  of: number;
}

export interface RunStepsTable {
  id: Generated<string>;
  run_id: string;
  /** Order of the step within the run (across flows and rows). */
  position: number;
  flow_id: string;
  flow_file: string | null;
  row_label: string | null;
  /** 1-based dataset row number, when the flow ran once per row. */
  row_number: number | null;
  phase: (typeof PHASES)[number];
  step_id: string;
  label: string | null;
  channel: string;
  status: StepStatusValue;
  attempts: number;
  started_at: Timestamp | null;
  duration_ms: number;
  message: string | null;
  /** Assertions and extracted values, masked before writing. */
  outputs: JSONColumnType<Record<string, unknown>>;
  /** Evidence references, masked before writing. */
  evidence: JSONColumnType<unknown[]>;
  /** The flow run that produced the step (orchestrated runs). */
  run_flow_id: string | null;
  /** Position of the step within its flow run (orchestrated runs). */
  flow_step: number | null;
}

/** The browser videos and Playwright traces of one flow run or data row (ADR 0038). */
export interface RunRecordingsTable {
  id: Generated<string>;
  run_id: string;
  /** The flow run that recorded them (orchestrated runs); at most one row each. */
  run_flow_id: string | null;
  flow_id: string;
  flow_file: string | null;
  row_number: number | null;
  row_label: string | null;
  /** Evidence entries of kind video and trace, files replaced by their key as in run_steps. */
  evidence: JSONColumnType<unknown[]>;
  created_at: CreatedAt;
}

export interface ApiTokensTable {
  id: Generated<string>;
  name: string;
  /** SHA-256 of the token, hex. The token itself is never stored. */
  token_hash: string;
  /** First characters of the token, shown so people can tell tokens apart. */
  token_prefix: string;
  role: Role;
  /** Null means the token works for every project. */
  project_id: string | null;
  created_by: string;
  created_at: CreatedAt;
  expires_at: Timestamp | null;
  last_used_at: Timestamp | null;
  revoked_at: Timestamp | null;
}

/** A person's role inside one project, replacing their Keycloak role there (ADR 0067). */
export interface ProjectRolesTable {
  project_id: string;
  /** Keycloak username, lowercase. */
  username: string;
  role: Role;
  granted_by: string;
  /** When the role was last given or changed. */
  granted_at: UpdatedAt;
}

/** A person from the organisation's directory, kept in step through SCIM (ADR 0068). */
export interface PeopleTable {
  /** The SCIM id. A person removed and created again gets a new one. */
  id: Generated<string>;
  /** Lowercase; matched against the Keycloak username of whoever signs in. */
  user_name: string;
  external_id: string | null;
  display_name: string | null;
  given_name: string | null;
  family_name: string | null;
  email: string | null;
  active: Generated<boolean>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** Set when the directory removed the person; they stay refused. */
  removed_at: Timestamp | null;
}

/** A group from the organisation's directory, kept in step through SCIM (ADR 0069). */
export interface GroupsTable {
  /** The SCIM id. */
  id: Generated<string>;
  /** Unique without regard to case; projects name groups by it. */
  display_name: string;
  external_id: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface GroupMembersTable {
  group_id: string;
  person_id: string;
}

/** The role a project gives everyone in a group (ADR 0069). */
export interface ProjectGroupRolesTable {
  project_id: string;
  group_id: string;
  role: Role;
  granted_by: string;
  granted_at: UpdatedAt;
}

export interface AuditLogTable {
  id: Generated<string>;
  at: CreatedAt;
  actor: string;
  action: string;
  target_type: string;
  target_id: string | null;
  details: JSONColumnType<Record<string, unknown>>;
  /** The hash of the entry before, or 64 zeros for the first; set by the database (ADR 0071). */
  prev_hash: Generated<string>;
  /** sha256 over prev_hash and this entry's content; set by the database (ADR 0071). */
  hash: Generated<string>;
}

export const OUTBOX_STATUSES = ['pending', 'delivering', 'delivered', 'dead'] as const;
export type OutboxStatusValue = (typeof OUTBOX_STATUSES)[number];

/** One write to an outside service, waiting, in progress, done or given up (ADR 0029). */
export interface ConnectorOutboxTable {
  id: Generated<string>;
  connector: string;
  operation: string;
  idempotency_key: string;
  project_id: string | null;
  payload: JSONColumnType<Record<string, unknown>>;
  status: ColumnType<OutboxStatusValue, OutboxStatusValue | undefined, OutboxStatusValue>;
  attempts: ColumnType<number, number | undefined, number>;
  max_attempts: number;
  next_attempt_at: ColumnType<Date, Date | string | undefined, Date | string>;
  /** While a worker delivers the row; after this time another worker may claim it. */
  locked_until: Timestamp | null;
  last_error: string | null;
  /** What the outside service answered, for example the Jira issue key. */
  result: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  delivered_at: Timestamp | null;
}

/** A person's open pull request for one flow file of a project linked to GitHub (ADR 0031). */
export interface FlowDraftsTable {
  id: Generated<string>;
  project_id: string;
  /** Who saved, as the audit log names them (`user:alice`, `token:…`). */
  actor: string;
  /** The flow file inside the project's flows folder. */
  file: string;
  repo_owner: string;
  repo_name: string;
  /** The branch the pull request merges into: the project's branch when it was opened. */
  base_branch: string;
  branch: string;
  pr_number: number;
  pr_url: string;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** Every table the API owns. */
export interface Database {
  projects: ProjectsTable;
  environments: EnvironmentsTable;
  data_sets: DataSetsTable;
  pool_leases: PoolLeasesTable;
  element_fingerprints: ElementFingerprintsTable;
  heal_proposals: HealProposalsTable;
  screenshot_baselines: ScreenshotBaselinesTable;
  screenshot_reviews: ScreenshotReviewsTable;
  run_triage: RunTriageTable;
  runs: RunsTable;
  run_steps: RunStepsTable;
  audit_log: AuditLogTable;
  api_tokens: ApiTokensTable;
  project_roles: ProjectRolesTable;
  people: PeopleTable;
  groups: GroupsTable;
  group_members: GroupMembersTable;
  project_group_roles: ProjectGroupRolesTable;
  run_flows: RunFlowsTable;
  run_recordings: RunRecordingsTable;
  schedules: SchedulesTable;
  connector_outbox: ConnectorOutboxTable;
  flow_drafts: FlowDraftsTable;
}

export type Project = Selectable<ProjectsTable>;
export type NewProject = Insertable<ProjectsTable>;
export type ProjectUpdate = Updateable<ProjectsTable>;
export type Environment = Selectable<EnvironmentsTable>;
export type DataSet = Selectable<DataSetsTable>;
export type PoolLease = Selectable<PoolLeasesTable>;
export type ElementFingerprintRow = Selectable<ElementFingerprintsTable>;
export type HealProposalRow = Selectable<HealProposalsTable>;
export type ScreenshotBaselineRow = Selectable<ScreenshotBaselinesTable>;
export type ScreenshotReviewRow = Selectable<ScreenshotReviewsTable>;
export type RunTriageRow = Selectable<RunTriageTable>;
export type Run = Selectable<RunsTable>;
export type RunStep = Selectable<RunStepsTable>;
export type AuditEntry = Selectable<AuditLogTable>;
export type ApiToken = Selectable<ApiTokensTable>;
export type ProjectRole = Selectable<ProjectRolesTable>;
export type Person = Selectable<PeopleTable>;
export type Group = Selectable<GroupsTable>;
export type ProjectGroupRole = Selectable<ProjectGroupRolesTable>;
export type RunFlow = Selectable<RunFlowsTable>;
export type RunRecording = Selectable<RunRecordingsTable>;
export type Schedule = Selectable<SchedulesTable>;
export type OutboxRow = Selectable<ConnectorOutboxTable>;
export type FlowDraft = Selectable<FlowDraftsTable>;
