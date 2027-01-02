/**
 * The OpenAPI 3.1 document served at /openapi.json (build plan slice 1.10). Request schemas are the same zod
 * schemas that validate requests; response schemas are in schemas.ts. openapi.test.ts checks that every route
 * the app serves is listed in ROUTES, and openapi.integration.test.ts checks real responses against them.
 */
import { z } from 'zod';
import { MeQuery } from '../auth/me.controller.js';
import { ExportAuditQuery, VerifyAuditQuery } from '../audit-log/audit.controller.js';
import { SetGroupRoleBody } from '../auth/group-roles.controller.js';
import { SetPersonRoleBody } from '../auth/people.controller.js';
import { CreateTokenBody, ListTokensQuery } from '../auth/tokens.controller.js';
import type { Role } from '../db/types.js';
import { DataSetBody } from '../data-sets/content.js';
import { ListProposalsQuery } from '../heal/proposals.controller.js';
import { ListScreenshotReviewsQuery } from '../heal/screenshots.controller.js';
import { FinishRecordingBody, RecordingInputBody, StartRecordingBody } from '../projects/recordings.controller.js';
import { EnvironmentBody } from '../environments/content.js';
import { AuthorDraftBody, FlowSourceQuery, FlowsQuery, SaveFlowBody, ValidateFlowBody } from '../projects/flows.controller.js';
import { CreateProjectBody, UpdateProjectBody } from '../projects/projects.controller.js';
import { MakeFlowBody } from '../projects/templates.controller.js';
import { ChecksBody } from '../projects/checks.js';
import { JiraBody } from '../projects/jira.js';
import { TestRailBody } from '../projects/testrail.js';
import { XrayBody } from '../projects/xray.js';
import { ZephyrBody } from '../projects/zephyr.js';
import { NotificationsBody, TestMessageBody } from '../projects/notifications.js';
import { LinkRepositoryBody } from '../projects/repository.js';
import { DashboardQuery } from '../runs/dashboard.js';
import { StepTrendsQuery, TrendsQuery } from '../trends/trends.js';
import { ListRunsQuery } from '../runs/runs.controller.js';
import { StartRunBody } from '../runs/selection.js';
import { CreateScheduleBody, UpdateScheduleBody } from '../schedules/schedules.controller.js';
import * as S from './schemas.js';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface ResponseDoc {
  description: string;
  /** JSON body schema; omit for responses without a JSON body. */
  schema?: z.ZodType;
  /** For non-JSON bodies, for example application/xml. */
  contentType?: string;
}

export interface RouteDoc {
  method: HttpMethod;
  /** Express-style path as the app serves it, for example /v1/projects/:projectId. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  /** Lowest role, or null for routes that need no token. */
  role: Role | null;
  query?: z.ZodObject;
  body?: z.ZodType;
  responses: Record<number, ResponseDoc>;
}

const PROJECT = 'Project id or slug.';
const ok = (description: string, schema?: z.ZodType): ResponseDoc => (schema ? { description, schema } : { description });

export const ROUTES: RouteDoc[] = [
  {
    method: 'get',
    path: '/health',
    tag: 'Service',
    summary: 'Health, including the database connection',
    role: null,
    responses: { 200: ok('The API and its database are working', S.HealthResponse), 503: ok('The database cannot be reached', S.HealthResponse) },
  },
  {
    method: 'get',
    path: '/openapi.json',
    tag: 'Service',
    summary: 'This OpenAPI document',
    role: null,
    responses: { 200: { description: 'OpenAPI 3.1 document', contentType: 'application/json' } },
  },
  {
    method: 'get',
    path: '/v1/me',
    tag: 'Tokens',
    summary: 'Who is calling, and what they may do',
    description:
      'The studio uses `can` to show only the actions the API would allow. With `?project=`, `role` and `can` are for that project, where a signed-in person may have a role of their own.',
    role: 'viewer',
    query: MeQuery,
    responses: { 200: ok('The caller, their role and allowed actions', S.Me) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/people',
    tag: 'People',
    summary: 'List the people this project gives a role of their own',
    description: 'Everyone else has their Keycloak role here.',
    role: 'viewer',
    responses: { 200: ok('People by username', S.PeopleList) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/people/:username',
    tag: 'People',
    summary: "Give a person a role in this project, or change it",
    description:
      "The role replaces the person's Keycloak role inside this project, higher or lower. Nobody gives a role above their own here, or changes someone whose role here is above theirs. Audited as `project_role.set`.",
    role: 'admin',
    body: SetPersonRoleBody,
    responses: { 200: ok("The person's role in this project", S.Person) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/people/:username',
    tag: 'People',
    summary: "Remove a person's role in this project",
    description: 'They have their Keycloak role here again. Removing a role nobody has is harmless. Audited as `project_role.remove`.',
    role: 'admin',
    responses: { 204: ok('Removed') },
  },
  {
    method: 'get',
    path: '/v1/groups',
    tag: 'People',
    summary: "List the groups your organisation's directory sent through SCIM",
    description: 'Projects give these groups roles. Groups and their members are kept in step by the directory (ADR 0069).',
    role: 'viewer',
    responses: { 200: ok('Groups by name', S.DirectoryGroupList) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/groups',
    tag: 'People',
    summary: 'List the directory groups this project gives a role',
    description: "A person's own role here comes first; otherwise the highest role of their groups here replaces their Keycloak role.",
    role: 'viewer',
    responses: { 200: ok('Groups by name', S.GroupRoleList) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/groups/:group',
    tag: 'People',
    summary: 'Give a directory group a role in this project, or change it',
    description:
      "`:group` is the group's SCIM id or its name. Everyone in the group has the role here unless they have a role of their own. Nobody gives a role above their own here, or changes a group whose role here is above theirs. Audited as `project_group_role.set`.",
    role: 'admin',
    body: SetGroupRoleBody,
    responses: { 200: ok("The group's role in this project", S.GroupRole) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/groups/:group',
    tag: 'People',
    summary: "Remove a group's role in this project",
    description: 'Its members have their own or Keycloak role here again. Removing a role no group has is harmless. Audited as `project_group_role.remove`.',
    role: 'admin',
    responses: { 204: ok('Removed') },
  },
  {
    method: 'get',
    path: '/v1/audit/verify',
    tag: 'Audit',
    summary: "Check the audit log's hash chain",
    description:
      'Each entry carries the hash of the one before it (ADR 0071). Recomputes every hash and reports the first entry that was changed, removed or put in later. Needs access to every project.',
    role: 'admin',
    query: VerifyAuditQuery,
    responses: { 200: ok('What the check found', S.AuditReport) },
  },
  {
    method: 'get',
    path: '/v1/audit/export',
    tag: 'Audit',
    summary: 'Export the audit log',
    description: 'Every entry with its hashes, oldest first, as a download: JSON Lines or CSV, with `at` to the microsecond as hashed. Needs access to every project.',
    role: 'admin',
    query: ExportAuditQuery,
    responses: { 200: { description: 'JSON Lines, one entry per line (CSV with format=csv)', contentType: 'application/x-ndjson' } },
  },
  {
    method: 'post',
    path: '/v1/tokens',
    tag: 'Tokens',
    summary: 'Create an API token (shown once)',
    description: 'Nobody can create a token with a role above their own, or outside their project.',
    role: 'admin',
    body: CreateTokenBody,
    responses: { 201: ok('The token, including the token itself', S.CreatedToken) },
  },
  {
    method: 'get',
    path: '/v1/tokens',
    tag: 'Tokens',
    summary: 'List tokens (never the tokens themselves)',
    role: 'admin',
    query: ListTokensQuery,
    responses: { 200: ok('Tokens, newest first', S.TokenList) },
  },
  {
    method: 'delete',
    path: '/v1/tokens/:tokenId',
    tag: 'Tokens',
    summary: 'Revoke a token',
    description: 'Takes effect on the next request. Revoking again is harmless.',
    role: 'admin',
    responses: { 204: ok('Revoked') },
  },
  {
    method: 'post',
    path: '/v1/projects',
    tag: 'Projects',
    summary: 'Create a project',
    description: 'Needs a token for all projects.',
    role: 'admin',
    body: CreateProjectBody,
    responses: { 201: ok('The project', S.Project), 409: ok('A project with this slug exists', S.ErrorResponse) },
  },
  { method: 'get', path: '/v1/projects', tag: 'Projects', summary: 'List projects', role: 'viewer', responses: { 200: ok('Projects by slug', S.ProjectList) } },
  { method: 'get', path: '/v1/projects/:projectId', tag: 'Projects', summary: 'Read a project', role: 'viewer', responses: { 200: ok('The project', S.Project) } },
  {
    method: 'patch',
    path: '/v1/projects/:projectId',
    tag: 'Projects',
    summary: 'Change a project name or flows path',
    role: 'admin',
    body: UpdateProjectBody,
    responses: { 200: ok('The project', S.Project) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId',
    tag: 'Projects',
    summary: 'Delete a project with its environments, runs and project tokens',
    role: 'owner',
    responses: { 204: ok('Deleted') },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/repository',
    tag: 'Projects',
    summary: 'Read the repository the project takes its flows from',
    role: 'viewer',
    responses: { 200: ok('The linked repository and the commit the flows come from', S.Repository), 404: ok('The project is not linked to a repository', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/repository',
    tag: 'Projects',
    summary: 'Link a GitHub repository: the flows then come from it instead of flowsPath',
    description:
      'Needs the Chainwright GitHub App installed on the repository. The branch (default: the repository\'s default branch) is pulled and checked out before the link is saved; `path` is the flows folder inside the repository (ADR 0030).',
    role: 'admin',
    body: LinkRepositoryBody,
    responses: {
      200: ok('Linked and pulled', S.Repository),
      409: ok('GitHub is not set up on the API, the app is not installed, or the branch or folder does not exist', S.ErrorResponse),
      502: ok('GitHub could not be reached or the pull failed', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/repository/sync',
    tag: 'Projects',
    summary: 'Pull the linked repository now',
    description: 'The API also pulls every CW_GIT_SYNC_SECONDS. A failed pull keeps the flows of the last good commit and is shown in `syncError`.',
    role: 'runner',
    responses: { 200: ok('Pulled', S.Repository), 404: ok('The project is not linked to a repository', S.ErrorResponse), 502: ok('The pull failed', S.ErrorResponse) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/repository',
    tag: 'Projects',
    summary: 'Unlink the repository: the flows come from flowsPath again',
    description: 'Pull request checks are turned off with it.',
    role: 'admin',
    responses: { 204: ok('Unlinked'), 404: ok('The project is not linked to a repository', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/repository/checks',
    tag: 'Projects',
    summary: 'Choose the tests that run on pull requests into the linked branch',
    description:
      'A pull request opened, reopened or updated on GitHub runs these tests from its own commit and reports a commit status (ADR 0032). The environment must exist and the selection must match flows on the linked branch now.',
    role: 'admin',
    body: ChecksBody,
    responses: {
      200: ok('Saved', S.Repository),
      400: ok('The selection matches no flows', S.ErrorResponse),
      404: ok('The project is not linked to a repository, or the environment does not exist', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/repository/checks',
    tag: 'Projects',
    summary: 'Turn pull request checks off',
    role: 'admin',
    responses: { 204: ok('Turned off'), 404: ok('The project is not linked to a repository', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/jira',
    tag: 'Projects',
    summary: 'Read where failed runs file Jira issues',
    role: 'viewer',
    responses: { 200: ok('The Jira link', S.Jira), 404: ok('The project is not linked to Jira', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/jira',
    tag: 'Projects',
    summary: 'Link a Jira project: each failing test of a failed run is filed as an issue',
    description:
      'The API token is read from the secret named by `tokenSecret` (default jira_api_token) in the secret store; the account, the project and the issue type are checked with Jira before anything is saved (ADR 0033). Failed runs that finish from then on are filed; a test that already has an open issue gets a comment instead.',
    role: 'admin',
    body: JiraBody,
    responses: {
      200: ok('Linked', S.Jira),
      409: ok('The token secret is missing, Jira refused the account, or the project or issue type does not exist', S.ErrorResponse),
      502: ok('Jira could not be reached', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/jira',
    tag: 'Projects',
    summary: 'Unlink Jira; issues already filed stay in Jira',
    role: 'admin',
    responses: { 204: ok('Unlinked'), 404: ok('The project is not linked to Jira', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/testrail',
    tag: 'Projects',
    summary: 'Read where finished runs send their results in TestRail',
    role: 'viewer',
    responses: { 200: ok('The TestRail link', S.TestRail), 404: ok('The project is not linked to TestRail', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/testrail',
    tag: 'Projects',
    summary: 'Link a TestRail project: each finished run sends its results to a new test run',
    description:
      'The API key is read from the secret named by `keySecret` (default testrail_api_key) in the secret store; the account, the project and the suite are checked with TestRail before anything is saved (ADR 0053). A test is sent when `cases` maps its flow file or id to a case, or its flow says `requirement: TestRail:C12`. Runs that finish from then on add a test run with those cases and a result for each, linking back to the run.',
    role: 'admin',
    body: TestRailBody,
    responses: {
      200: ok('Linked', S.TestRail),
      409: ok('The key secret is missing, TestRail refused the account, the project or suite does not exist, or the project needs a suiteId', S.ErrorResponse),
      502: ok('TestRail could not be reached', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/testrail',
    tag: 'Projects',
    summary: 'Unlink TestRail; test runs already sent stay in TestRail',
    role: 'admin',
    responses: { 204: ok('Unlinked'), 404: ok('The project is not linked to TestRail', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/zephyr',
    tag: 'Projects',
    summary: 'Read where finished runs send their results in Zephyr Scale',
    role: 'viewer',
    responses: { 200: ok('The Zephyr Scale link', S.Zephyr), 404: ok('The project is not linked to Zephyr Scale', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/zephyr',
    tag: 'Projects',
    summary: 'Link a Jira project in Zephyr Scale: each finished run sends its results to a new test cycle',
    description:
      'The API access token is read from the secret named by `tokenSecret` (default zephyr_api_token) in the secret store, and checked against the project before anything is saved (ADR 0054). A test is sent when `cases` maps its flow file or id to a test case, or its flow says `requirement: Zephyr:PAY-T12`. Runs that finish from then on add a test cycle with an execution per mapped test case, linking back to the run.',
    role: 'admin',
    body: ZephyrBody,
    responses: {
      200: ok('Linked', S.Zephyr),
      409: ok('The token secret is missing, Zephyr Scale refused the token, or the project does not exist or has Zephyr Scale off', S.ErrorResponse),
      502: ok('Zephyr Scale could not be reached', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/zephyr',
    tag: 'Projects',
    summary: 'Unlink Zephyr Scale; test cycles already sent stay in Zephyr Scale',
    role: 'admin',
    responses: { 204: ok('Unlinked'), 404: ok('The project is not linked to Zephyr Scale', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/xray',
    tag: 'Projects',
    summary: 'Read where finished runs send their results in Xray',
    role: 'viewer',
    responses: { 200: ok('The Xray link', S.Xray), 404: ok('The project is not linked to Xray', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/xray',
    tag: 'Projects',
    summary: 'Link a Jira project in Xray: each finished run imports its results as a new test execution',
    description:
      'The API key is read from the secrets named by `clientIdSecret` and `clientSecretSecret` (default xray_client_id and xray_client_secret) in the secret store, and checked against the project before anything is saved (ADR 0055). A test is sent when `cases` maps its flow file or id to an Xray test, or its flow says `requirement: Xray:PAY-12`. Runs that finish from then on import a test execution with a result per mapped test, linking back to the run.',
    role: 'admin',
    body: XrayBody,
    responses: {
      200: ok('Linked', S.Xray),
      409: ok('A secret is missing, Xray refused the API key, or the project does not exist', S.ErrorResponse),
      502: ok('Xray could not be reached', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/xray',
    tag: 'Projects',
    summary: 'Unlink Xray; test executions already sent stay in Xray',
    role: 'admin',
    responses: { 204: ok('Unlinked'), 404: ok('The project is not linked to Xray', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/notifications',
    tag: 'Projects',
    summary: "Read the project's chat channels and notification rules",
    role: 'viewer',
    responses: { 200: ok('The notifications', S.Notifications), 404: ok('The project has no notifications', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/notifications',
    tag: 'Projects',
    summary: 'Set the chat channels and the rules that post finished runs to them',
    description:
      'A Microsoft Teams channel (`"type": "teams"`) posts an Adaptive Card through a workflow webhook whose URL is in the secret named by `webhookSecret` (default teams_webhook_url). A Slack channel posts through an incoming webhook (the secret named by `webhookSecret`, default slack_webhook_url, holds its URL) or with a bot token (`tokenSecret`) to `channel`. Rules post on `failure` (every failed run), `recovery` (a passing run after a failed run of the same tests in the same environment) or `every_run`, optionally only in some `environments`. Each run posts at most once to each channel. Runs that finish from the first save on are posted (ADR 0051).',
    role: 'admin',
    body: NotificationsBody,
    responses: {
      200: ok('Set', S.Notifications),
      409: ok('A secret a channel names is not set', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/notifications',
    tag: 'Projects',
    summary: 'Remove the notifications; finished runs post nothing',
    role: 'admin',
    responses: { 204: ok('Removed'), 404: ok('The project has no notifications', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/notifications/test',
    tag: 'Projects',
    summary: 'Send a test message to one channel now',
    description:
      'Posts a short test message to the channel straight away, not through the outbox, so the answer says whether Slack or Teams took it. Audit log: project.notifications.test.',
    body: TestMessageBody,
    role: 'admin',
    responses: {
      200: ok('Sent', S.TestMessage),
      404: ok('The project has no notifications, or no channel by that name', S.ErrorResponse),
      409: ok("The channel's secret is not set, or Slack or Teams refused the message", S.ErrorResponse),
      502: ok('Slack or Teams is busy or cannot be reached', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/webhooks/github',
    tag: 'Webhooks',
    summary: "The Chainwright GitHub App's webhook",
    description:
      "Checked by its X-Hub-Signature-256 signature (CW_GITHUB_WEBHOOK_SECRET) instead of a token. A pull request into a linked branch runs the project's checks on its commit; a push to a linked branch pulls it. Answers at once; runs and statuses follow.",
    role: null,
    responses: {
      202: ok('Verified; what happens for each linked project', S.WebhookAnswer),
      400: ok('The body is not JSON', S.ErrorResponse),
      401: ok('The signature is missing or wrong', S.ErrorResponse),
      503: ok('The API has no webhook secret', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/webhooks/gitlab',
    tag: 'Webhooks',
    summary: "GitLab's webhook",
    description:
      "Checked by its X-Gitlab-Token secret token (CW_GITLAB_WEBHOOK_SECRET) instead of an API token. A merge request into a linked branch that is opened, reopened or gets new commits runs the project's checks on its commit; a push to a linked branch pulls it. Answers at once; runs and pipeline statuses follow (ADR 0073).",
    role: null,
    responses: {
      202: ok('Verified; what happens for each linked project', S.WebhookAnswer),
      400: ok('The body is not JSON', S.ErrorResponse),
      401: ok('The secret token is missing or wrong', S.ErrorResponse),
      409: ok('The API is not connected to GitLab', S.ErrorResponse),
      503: ok('The API has no GitLab webhook secret', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/webhooks/bitbucket',
    tag: 'Webhooks',
    summary: "Bitbucket's webhook",
    description:
      "Checked by its X-Hub-Signature (HMAC-SHA256 with CW_BITBUCKET_WEBHOOK_SECRET) instead of an API token. A pull request into a linked branch that is created or updated runs the project's checks on its commit (each commit once); a push to a linked branch pulls it. Answers at once; runs and build statuses follow (ADR 0074).",
    role: null,
    responses: {
      202: ok('Verified; what happens for each linked project', S.WebhookAnswer),
      400: ok('The body is not JSON', S.ErrorResponse),
      401: ok('The signature is missing or wrong', S.ErrorResponse),
      409: ok('The API is not connected to Bitbucket', S.ErrorResponse),
      503: ok('The API has no Bitbucket webhook secret', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/webhooks/azure-repos',
    tag: 'Webhooks',
    summary: "Azure DevOps' service hook",
    description:
      "Checked by its basic authentication password (CW_AZURE_DEVOPS_WEBHOOK_SECRET, any user name) instead of an API token. The event is the body's eventType. A pull request into a linked branch that is created or updated runs the project's checks on its commit (each commit once); a push to a linked branch pulls it. Answers at once; runs and statuses follow (ADR 0075).",
    role: null,
    responses: {
      202: ok('Verified; what happens for each linked project', S.WebhookAnswer),
      400: ok('The body is not JSON', S.ErrorResponse),
      401: ok('The password is missing or wrong', S.ErrorResponse),
      409: ok('The API is not connected to Azure DevOps', S.ErrorResponse),
      503: ok('The API has no Azure DevOps webhook secret', S.ErrorResponse),
    },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/environments',
    tag: 'Environments',
    summary: 'List environments',
    role: 'viewer',
    responses: { 200: ok('Environments by name', S.EnvironmentList) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/environments/:name',
    tag: 'Environments',
    summary: 'Read an environment',
    role: 'viewer',
    responses: { 200: ok('The environment', S.Environment) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/environments/:name',
    tag: 'Environments',
    summary: 'Create or replace an environment',
    description:
      'Holds the env, data, databases, web, ussd, sms, mobile and perf sections of an --env-file plus secret names. Secret values are refused with 400 secret_value; perf.k6 is refused, since workers choose their k6 program (CW_K6).',
    role: 'admin',
    body: EnvironmentBody,
    responses: { 200: ok('Replaced', S.Environment), 201: ok('Created', S.Environment) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/environments/:name',
    tag: 'Environments',
    summary: 'Delete an environment',
    role: 'admin',
    responses: { 204: ok('Deleted') },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/data-sets',
    tag: 'Data sets',
    summary: 'List data sets',
    description: 'Names, row counts, columns and hashes; without the rows.',
    role: 'viewer',
    responses: { 200: ok('Data sets by name', S.DataSetList) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/data-sets/:name',
    tag: 'Data sets',
    summary: 'Read a data set with its rows',
    role: 'viewer',
    responses: { 200: ok('The data set', S.DataSet), 404: ok('No such data set', S.ErrorResponse) },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/data-sets/:name',
    tag: 'Data sets',
    summary: 'Create or replace a data set',
    description:
      'Rows for flows with data: { set: name }: give rows, or content with format csv, yaml or json. At most 10,000 rows and 1 MB. Secret values are refused with 400 secret_value; write secret:<name> in the cell instead.',
    role: 'author',
    body: DataSetBody,
    responses: { 200: ok('Replaced', S.DataSet), 201: ok('Created', S.DataSet), 400: ok('Not valid, or holds secret values', S.ErrorResponse) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/data-sets/:name',
    tag: 'Data sets',
    summary: 'Delete a data set',
    role: 'author',
    responses: { 204: ok('Deleted'), 404: ok('No such data set', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/data-sets/:name/leases',
    tag: 'Data sets',
    summary: 'List the rows of a pool that runs hold',
    description: 'Leases of flows that use the data set with data: { pool: name }, oldest first, including expired ones not yet taken over.',
    role: 'viewer',
    responses: { 200: ok('Leases', S.PoolLeaseList), 404: ok('No such data set', S.ErrorResponse) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/data-sets/:name/leases/:leaseId',
    tag: 'Data sets',
    summary: 'Release a lease by hand',
    description: 'For a row a stuck run holds. Another run may take the row at once, even while the run that held it is still going.',
    role: 'author',
    responses: { 204: ok('Released'), 404: ok('No such lease', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/flows',
    tag: 'Flows',
    summary: "List the project's flows, like cw list --json",
    role: 'viewer',
    query: FlowsQuery,
    responses: { 200: ok('Flows with tags, channels, rows and validation issues', S.FlowList), 409: ok('The flows folder is missing or outside CW_FLOWS_ROOT', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/flows/source',
    tag: 'Flows',
    summary: 'Read one flow file: its text, validation issues with lines, and an outline of its steps',
    description:
      "Only `*.flow.yaml` files inside the project folder are served. Use a `file` value from the flows list. With `version=mine` on a project linked to GitHub, the file comes from the caller's open pull request when they have one (ADR 0031).",
    role: 'viewer',
    query: FlowSourceQuery,
    responses: {
      200: ok('The flow file', S.FlowSource),
      404: ok('No such flow file in the project folder', S.ErrorResponse),
      413: ok('The file is larger than 1 MB', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/flows/validate',
    tag: 'Flows',
    summary: 'Check flow text without saving it',
    description:
      "Runs the checks of saving and listing on `content` as if it were saved at `file`, so datasets next to that file are found. Nothing is stored. Problems are the answer (`valid`, `errors`, `warnings`, the listing's issues with lines), not an error. The MCP server's validate_flow tool uses it (ADR 0046).",
    role: 'viewer',
    body: ValidateFlowBody,
    responses: {
      200: ok('The checks: valid, issue counts, the listing and an outline of the steps', S.FlowValidation),
      400: ok('The file is not a flow file path', S.ErrorResponse),
      413: ok('The text is larger than 1 MB', S.ErrorResponse),
    },
  },
  {
    method: 'put',
    path: '/v1/projects/:projectId/flows/source',
    tag: 'Flows',
    summary: 'Save a flow file from the studio editor',
    description:
      'Send the `hash` the file had when you loaded it, or null to create a new file. The text must be a valid flow; steps with only a plain-English intent are fine. Written to the audit log (ADR 0027). For a project linked to GitHub the file is committed to your own branch with a pull request instead (ADR 0031): 201 opens it, 200 adds a commit to your open one; `ai` labels it ai-authored.',
    role: 'author',
    body: SaveFlowBody,
    responses: {
      200: ok('Saved, or added to your open pull request', S.FlowSource.or(S.PullRequestSave)),
      201: ok('Created, or a pull request opened', S.FlowSource.or(S.PullRequestSave)),
      400: ok('The flow has errors (details.issues, with lines)', S.ErrorResponse),
      409: ok('The file changed since it was loaded (also on GitHub), already exists, or the folder is read-only', S.ErrorResponse),
    },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/templates',
    tag: 'Flows',
    summary: 'List the process templates a new flow can be made from',
    description:
      "Chainwright's own templates and the project's, in the templates/ folder of its flows folder (`<name>.template.yaml`); a project template hides one of Chainwright's with the same name. Each comes with its parameters. Templates with mistakes are listed apart under `broken`, with the mistakes (ADR 0050).",
    role: 'viewer',
    responses: { 200: ok('The templates, the project\'s first', S.TemplateList), 409: ok('The flows folder is missing or outside CW_FLOWS_ROOT', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/templates/:name/flow',
    tag: 'Flows',
    summary: 'Make a flow from a template with these values',
    description:
      'Fills in the template with `values` (text, by parameter name; parameters left out take their default) and returns the flow text. Nothing is saved: save it with PUT .../flows/source, as the studio does.',
    role: 'viewer',
    body: MakeFlowBody,
    responses: {
      200: ok('The flow text and a file name for it', S.TemplateFlow),
      400: ok('A value is missing or wrong (details.issues, with field values.<parameter>)', S.ErrorResponse),
      404: ok('No such template', S.ErrorResponse),
      409: ok('The template has mistakes (details.issues)', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/flows/author',
    tag: 'Flows',
    summary: 'Ask the AI Author to compile plain-English steps of a draft',
    description:
      'Runs the Author through the LLM gateway on the draft and returns the text with accepted proposals, plus questions where it needs more detail. Nothing is saved. `environment` lends its setting and secret names to the Author. With `explore`, the earlier steps run for real in the API process against `environment` (cleanup steps are not run), and each web step is written against the page it starts on; each result says which page in `grounding`.',
    role: 'author',
    body: AuthorDraftBody,
    responses: {
      200: ok('Proposals, questions and the updated text', S.AuthorOutcome),
      400: ok('The draft has errors, names a step that does not exist, or asks to explore without an environment', S.ErrorResponse),
      429: ok('Too many explorations are running on this API at once', S.ErrorResponse),
      503: ok('The API has no LLM gateway set up (CW_GATEWAY_URL), or no browser for exploring', S.ErrorResponse),
    },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/runs',
    tag: 'Runs',
    summary: 'Start a run',
    description:
      'Selects flows like cw run. Answers 202 at once, or 200 with the finished run when wait is true. Send the header X-Chainwright-Client: mcp to record the run as started through the MCP server (trigger mcp).',
    role: 'runner',
    body: StartRunBody,
    responses: { 200: ok('The finished run (wait: true)', S.Run), 202: ok('The queued run', S.Run) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/runs',
    tag: 'Runs',
    summary: 'List runs, newest first',
    role: 'viewer',
    query: ListRunsQuery,
    responses: { 200: ok('A page of runs', S.RunList) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/dashboard',
    tag: 'Runs',
    summary: 'Recent runs, pass rate by business process and failing flows',
    description: 'Worked out from the runs queued in the last days (default 30, at most 90).',
    role: 'viewer',
    query: DashboardQuery,
    responses: { 200: ok('The dashboard', S.Dashboard) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/trends',
    tag: 'Runs',
    summary: "Each test's pass rate and duration over time, and which tests are flaky",
    description:
      'Read from the runs copied to ClickHouse (ADR 0064), of the last days (default 30, at most 365), in one environment or all. A test is flaky when it passed and failed on the same commit; for runs with no commit, when two or more results differ from the ones just before and after them.',
    role: 'viewer',
    query: TrendsQuery,
    responses: { 200: ok('The trends', S.Trends), 503: ok('The API has no ClickHouse set up (CW_CLICKHOUSE_HOST), or it cannot be read', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/trends/steps',
    tag: 'Runs',
    summary: "A test's steps with their pass rates and durations over time",
    role: 'viewer',
    query: StepTrendsQuery,
    responses: {
      200: ok("The test's steps", S.StepTrends),
      404: ok('The test has no results in the window', S.ErrorResponse),
      503: ok('The API has no ClickHouse set up (CW_CLICKHOUSE_HOST), or it cannot be read', S.ErrorResponse),
    },
  },
  { method: 'get', path: '/v1/runs/:runId', tag: 'Runs', summary: 'Read a run with every step', role: 'viewer', responses: { 200: ok('The run', S.RunDetail) } },
  {
    method: 'post',
    path: '/v1/runs/:runId/cancel',
    tag: 'Runs',
    summary: 'Cancel a run',
    description:
      'Answers at once. The running step stops, the remaining steps and flows are skipped, cleanup (teardown) steps still run, and the run then ends cancelled.',
    role: 'runner',
    responses: {
      202: ok('Cancellation requested; the run is still finishing', S.Run),
      409: ok('The run has already finished, or (in-process mode) runs in another API process', S.ErrorResponse),
    },
  },
  {
    method: 'get',
    path: '/v1/runs/:runId/junit',
    tag: 'Runs',
    summary: 'Download the JUnit report',
    role: 'viewer',
    responses: { 200: { description: 'JUnit XML', contentType: 'application/xml' }, 409: ok('The run has not finished, or ended in error', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/runs/:runId/events',
    tag: 'Runs',
    summary: 'Live run events (server-sent events)',
    description:
      'run:queued, run:started, step:start, step:end and run:finished, then the stream ends. Send Last-Event-ID to resume. See docs/guides/api.md.',
    role: 'viewer',
    responses: { 200: { description: 'Event stream', contentType: 'text/event-stream' } },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/schedules',
    tag: 'Schedules',
    summary: 'Create a schedule',
    description:
      'Starts a run of the selected flows on a cron expression (five fields, read in timezone, default UTC). The selection must run now. Needs CW_RUN_EXECUTOR=temporal.',
    role: 'admin',
    body: CreateScheduleBody,
    responses: {
      201: ok('The schedule', S.Schedule),
      409: ok('A schedule with this name exists, or this API does not run through Temporal', S.ErrorResponse),
      503: ok('Temporal did not accept the schedule; nothing was saved', S.ErrorResponse),
    },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/schedules',
    tag: 'Schedules',
    summary: 'List schedules',
    role: 'viewer',
    responses: { 200: ok('Schedules by name', S.ScheduleList) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/schedules/:scheduleId',
    tag: 'Schedules',
    summary: 'Read a schedule, with its next times and last run',
    role: 'viewer',
    responses: { 200: ok('The schedule', S.Schedule) },
  },
  {
    method: 'patch',
    path: '/v1/projects/:projectId/schedules/:scheduleId',
    tag: 'Schedules',
    summary: 'Change, pause or resume a schedule',
    description: 'Fields left out keep their value. paused: true stops it firing; false resumes it.',
    role: 'admin',
    body: UpdateScheduleBody,
    responses: { 200: ok('The schedule', S.Schedule), 503: ok('Temporal did not accept the change; nothing was saved', S.ErrorResponse) },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/schedules/:scheduleId',
    tag: 'Schedules',
    summary: 'Delete a schedule',
    description: 'Its runs are kept, with scheduleId cleared.',
    role: 'admin',
    responses: { 204: ok('Deleted') },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/schedules/:scheduleId/trigger',
    tag: 'Schedules',
    summary: 'Start a run of the schedule now',
    description: 'Works when the schedule is paused or its last run is still going. Find the run in lastRun or in the project runs.',
    role: 'runner',
    responses: { 202: ok('The run is starting', S.Schedule), 409: ok('This API does not run through Temporal', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/heal-proposals',
    tag: 'Healing',
    summary: 'List proposed fixes',
    description:
      'Fixes self-healing proposed when a web or mobile element was missing (ADR 0048), newest first: the target the flow has, the one proposed, the score and what matched, and the before and after pictures (web only). status chooses proposed (default), accepted, rejected, stale or all.',
    role: 'viewer',
    query: ListProposalsQuery,
    responses: { 200: ok('Proposed fixes', S.HealProposalList) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/heal-proposals/:proposalId/reject',
    tag: 'Healing',
    summary: 'Reject a proposed fix',
    description: 'Remembered for that step and target: the fix is not proposed again, and heal: use does not use it. Audited as heal.reject.',
    role: 'author',
    responses: { 200: ok('Rejected', S.HealProposal), 404: ok('No such proposal', S.ErrorResponse), 409: ok('Already accepted', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/heal-proposals/:proposalId/accept',
    tag: 'Healing',
    summary: 'Accept a proposed fix',
    description:
      'Changes only that target of that step in the flow file, keeping comments and the rest of the file (ADR 0027). A project linked to GitHub gets the change as a commit on your branch and a pull request (ADR 0031); others have the file written. When the file no longer has the old target there, the proposal becomes stale and nothing is written (409 proposal_stale). Audited as heal.accept.',
    role: 'author',
    responses: {
      200: ok('Accepted', S.AcceptedProposal),
      404: ok('No such proposal', S.ErrorResponse),
      409: ok('Already accepted, the file no longer fits the fix (proposal_stale), or the file changed while saving', S.ErrorResponse),
    },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/screenshot-reviews',
    tag: 'Healing',
    summary: 'List screenshot reviews',
    description:
      'Visual checks (expect: { screenshot }) that failed in runs through the API or the orchestrator (ADR 0057), newest first, one per flow, screenshot and browser: the new screenshot, the baseline and the difference. status chooses open (default), approved, dismissed or all.',
    role: 'viewer',
    query: ListScreenshotReviewsQuery,
    responses: { 200: ok('Screenshot reviews', S.ScreenshotReviewList) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/screenshot-reviews/:reviewId',
    tag: 'Healing',
    summary: 'Read a screenshot review',
    role: 'viewer',
    responses: { 200: ok('The review', S.ScreenshotReview), 404: ok('No such review', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/screenshot-reviews/:reviewId/approve',
    tag: 'Healing',
    summary: 'Approve a screenshot as the baseline',
    description: 'Later runs of the flow compare that screenshot (same name and browser) with this picture. Audited as screenshot.approve.',
    role: 'author',
    responses: { 200: ok('Approved', S.ScreenshotReview), 404: ok('No such review', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/screenshot-reviews/:reviewId/dismiss',
    tag: 'Healing',
    summary: 'Dismiss a screenshot review',
    description: 'Closes it and keeps the baseline; a later run that still differs opens it again. Audited as screenshot.dismiss.',
    role: 'author',
    responses: { 200: ok('Dismissed', S.ScreenshotReview), 404: ok('No such review', S.ErrorResponse), 409: ok('Already approved', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/recordings',
    tag: 'Flows',
    summary: 'Start a recording',
    description:
      "Opens a browser in the API on the environment's site (web.baseUrl) and records what the caller does in it as web actions (ADR 0060). At most two are open per API; one idle for 10 minutes closes. Audited as flow.record.",
    role: 'author',
    body: StartRecordingBody,
    responses: {
      200: ok('The recording', S.RecordingSession),
      201: ok('The recording', S.RecordingSession),
      400: ok('The environment has no web.baseUrl, or the address is on another site', S.ErrorResponse),
      404: ok('No such environment', S.ErrorResponse),
      429: ok('Too many recordings are open', S.ErrorResponse),
      503: ok('No Chromium on this API', S.ErrorResponse),
    },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/recordings/:recordingId',
    tag: 'Flows',
    summary: 'Read a recording',
    description: 'Where the page is and what has been recorded so far. Only the person who started it sees it.',
    role: 'author',
    responses: { 200: ok('The recording', S.RecordingSession), 404: ok('Not open, or started by someone else', S.ErrorResponse) },
  },
  {
    method: 'get',
    path: '/v1/projects/:projectId/recordings/:recordingId/events',
    tag: 'Flows',
    summary: 'Follow a recording',
    description:
      'Server-sent events: frame (a JPEG of the page as base64 image, with width and height in CSS pixels; the latest one first), action (a recorded action in one line), and end when the recording closes.',
    role: 'author',
    responses: { 200: { description: 'Event stream', contentType: 'text/event-stream' }, 404: ok('Not open', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/recordings/:recordingId/input',
    tag: 'Flows',
    summary: 'Use the page',
    description: 'A click at x, y (CSS pixels of the page picture), typed text, a key (Enter, Tab, Escape, Backspace, arrows, …) or a scroll. The recorder records what it does.',
    role: 'author',
    body: RecordingInputBody,
    responses: { 204: { description: 'Done' }, 404: ok('Not open', S.ErrorResponse), 409: ok('The browser could not do it', S.ErrorResponse) },
  },
  {
    method: 'post',
    path: '/v1/projects/:projectId/recordings/:recordingId/finish',
    tag: 'Flows',
    summary: 'Finish a recording',
    description:
      'Closes the browser and returns the flow file with the recorded step: a new flow, or the step added at the end of the steps of file (base, when given, is the text to add to). Nothing is written: save content with PUT .../flows/source and hash.',
    role: 'author',
    body: FinishRecordingBody,
    responses: {
      200: ok('The flow file with the recorded step', S.FinishedRecording),
      400: ok('The file cannot take the step (record_unwritable)', S.ErrorResponse),
      404: ok('Not open', S.ErrorResponse),
      409: ok('Nothing recorded yet', S.ErrorResponse),
    },
  },
  {
    method: 'delete',
    path: '/v1/projects/:projectId/recordings/:recordingId',
    tag: 'Flows',
    summary: 'Discard a recording',
    role: 'author',
    responses: { 204: { description: 'Closed' }, 404: ok('Not open', S.ErrorResponse) },
  },
];

const PARAMS: Record<string, string> = {
  projectId: PROJECT,
  tokenId: 'Token id.',
  name: 'Environment name, for example staging.',
  runId: 'Run id.',
  scheduleId: 'Schedule name or id.',
  proposalId: 'Proposed fix id.',
  recordingId: 'Recording id, from starting the recording.',
  group: "A directory group's SCIM id or name.",
};

/** Named schemas published under components.schemas. */
const NAMED: [string, z.ZodType][] = [
  ['Error', S.ErrorResponse],
  ['Health', S.HealthResponse],
  ['Token', S.Token],
  ['CreatedToken', S.CreatedToken],
  ['TokenList', S.TokenList],
  ['Project', S.Project],
  ['ProjectList', S.ProjectList],
  ['Environment', S.Environment],
  ['EnvironmentList', S.EnvironmentList],
  ['FlowListing', S.FlowListing],
  ['FlowList', S.FlowList],
  ['Run', S.Run],
  ['Evidence', S.Evidence],
  ['HealResult', S.HealResult],
  ['Step', S.Step],
  ['Recording', S.Recording],
  ['RecordingSession', S.RecordingSession],
  ['FinishedRecording', S.FinishedRecording],
  ['RunDetail', S.RunDetail],
  ['RunList', S.RunList],
  ['Schedule', S.Schedule],
  ['ScheduleList', S.ScheduleList],
  ['HealProposal', S.HealProposal],
  ['HealProposalList', S.HealProposalList],
  ['AcceptedProposal', S.AcceptedProposal],
];
const REQUESTS: [string, z.ZodType][] = [
  ['CreateTokenRequest', CreateTokenBody],
  ['CreateProjectRequest', CreateProjectBody],
  ['UpdateProjectRequest', UpdateProjectBody],
  ['EnvironmentRequest', EnvironmentBody],
  ['StartRunRequest', StartRunBody],
  ['CreateScheduleRequest', CreateScheduleBody],
  ['UpdateScheduleRequest', UpdateScheduleBody],
];

type Json = Record<string, unknown>;

/** Removes JSON Schema keys OpenAPI readers do not need, and regexes that only repeat a format. */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy);
  if (value === null || typeof value !== 'object') return value;
  const out: Json = {};
  const obj = value as Json;
  for (const [k, v] of Object.entries(obj)) {
    if (k === '$schema' || k === '$id') continue;
    if (k === 'pattern' && (obj['format'] === 'uuid' || obj['format'] === 'date-time')) continue;
    out[k] = tidy(v);
  }
  return out;
}

function components(entries: [string, z.ZodType][], io: 'input' | 'output'): { refs: Map<z.ZodType, string>; schemas: Json } {
  const registry = z.registry<{ id: string }>();
  const refs = new Map<z.ZodType, string>();
  for (const [id, schema] of entries) {
    registry.add(schema, { id });
    refs.set(schema, id);
  }
  const out = z.toJSONSchema(registry, { io, unrepresentable: 'any', uri: (id) => `#/components/schemas/${id}` }) as { schemas: Json };
  return { refs, schemas: tidy(out.schemas) as Json };
}

function inline(schema: z.ZodType): Json {
  return tidy(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })) as Json;
}

const STANDARD_ERRORS: Record<number, string> = {
  400: 'Invalid request; details.issues lists each field and problem',
  401: 'Missing, unknown, revoked or expired token',
  403: 'The token role is too low',
  404: 'Not found, or outside the token project',
};

/** Builds the document. Paths use OpenAPI {name} parameters. */
export function buildOpenApiDocument(version: string): Json {
  const responses = components(NAMED, 'output');
  const requests = components(REQUESTS, 'input');
  const ref = (schema: z.ZodType): Json => {
    const id = responses.refs.get(schema) ?? requests.refs.get(schema);
    return id ? { $ref: `#/components/schemas/${id}` } : inline(schema);
  };

  const paths: Record<string, Json> = {};
  for (const route of ROUTES) {
    const path = route.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const parameters: Json[] = [...route.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      description: PARAMS[m[1] ?? ''] ?? '',
      schema: { type: 'string' },
    }));
    if (route.query) {
      for (const [name, field] of Object.entries(route.query.shape as Record<string, z.ZodType>)) {
        parameters.push({ name, in: 'query', required: false, schema: inline(field) });
      }
    }
    if (route.path.endsWith('/events')) {
      parameters.push({ name: 'Last-Event-ID', in: 'header', required: false, description: 'Send only events after this id.', schema: { type: 'string' } });
    }

    const docResponses: Json = {};
    for (const [status, r] of Object.entries(route.responses)) {
      docResponses[status] = r.schema
        ? { description: r.description, content: { 'application/json': { schema: ref(r.schema) } } }
        : r.contentType
          ? { description: r.description, content: { [r.contentType]: { schema: { type: 'string' } } } }
          : { description: r.description };
    }
    if (route.role !== null) {
      const errors = [401, 403, 404, ...(route.body || route.query ? [400] : [])];
      for (const status of errors) {
        docResponses[String(status)] ??= { description: STANDARD_ERRORS[status], content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
      }
    }

    paths[path] ??= {};
    (paths[path] as Json)[route.method] = {
      tags: [route.tag],
      summary: route.summary,
      description: [route.description, route.role ? `Minimum role: ${route.role}.` : 'No token needed.'].filter(Boolean).join(' '),
      operationId: `${route.method}${path.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
      ...(route.role === null ? { security: [] } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(route.body ? { requestBody: { required: true, content: { 'application/json': { schema: ref(route.body) } } } } : {}),
      responses: docResponses,
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Chainwright control-plane API',
      version,
      description:
        'Projects, environments, flows and runs. Every route except /health and /openapi.json needs Authorization: Bearer <token>. Guide: docs/guides/api.md.',
    },
    security: [{ bearer: [] }],
    tags: ['Service', 'Tokens', 'People', 'Audit', 'Projects', 'Environments', 'Data sets', 'Flows', 'Runs', 'Schedules', 'Healing', 'Webhooks'].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'An API token (cwt_...), the bootstrap token, or a Keycloak access token when CW_OIDC_ISSUER is set' } },
      schemas: { ...responses.schemas, ...requests.schemas },
    },
  };
}
