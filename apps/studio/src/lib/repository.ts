/**
 * A project's Git repository in the studio (build plan slices 5.2b and 24.2c, ADRs 0030 and 0073): reading what people
 * type into the link form, and saying in plain words, in the host's own terms, where a project's flows come from.
 */
import { noErrors, type FieldIssue, type FormErrors } from './forms.ts';
import { PARALLEL_FLOWS_PROBLEM, parseParallelFlows } from './runs.ts';
import { gitWords, requestName, type GitProvider } from './git-hosts.ts';

export { gitWords, requestName, type GitProvider, type GitWords } from './git-hosts.ts';

/** The repository a project takes its flows from, as GET /v1/projects/:p/repository returns it. */
export interface RepositoryView {
  provider: GitProvider;
  owner: string;
  repo: string;
  branch: string;
  /** The flows folder inside the repository; '' is its top. */
  path: string;
  commit: string;
  syncedAt: string | null;
  /** Why the last pull failed; the flows still come from `commit`. */
  syncError: string | null;
  /** What runs on pull requests into `branch` (ADR 0032); null when pull request checks are off. */
  checks?: ChecksView | null;
}

/** The tests and environment of pull request checks, as the API stores them. */
export interface ChecksView {
  environment: string | null;
  paths: string[];
  tags: string[];
  excludeTags: string[];
  failFast: boolean;
  /** How many tests may run at the same time (ADR 0036); missing on checks saved before it, which run one at a time. */
  parallelFlows?: number;
}

/** What the person typed into the pull request checks form. Lists are one per line or separated by commas. */
export interface ChecksForm {
  paths: string;
  tags: string;
  excludeTags: string;
  environment: string;
  failFast: boolean;
  /** How many tests run at the same time, 1 to 16. */
  parallelFlows: string;
}

const list = (text: string): string[] =>
  text
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** The form's starting values: the saved checks, or every test with no environment. */
export function checksForm(checks: ChecksView | null | undefined): ChecksForm {
  const paths = checks?.paths.filter((p) => p !== '.') ?? [];
  return { paths: paths.join('\n'), tags: checks?.tags.join(', ') ?? '', excludeTags: checks?.excludeTags.join(', ') ?? '', environment: checks?.environment ?? '', failFast: checks?.failFast ?? false, parallelFlows: String(checks?.parallelFlows ?? 1) };
}

/** The body for PUT .../repository/checks, or the problems that stop the studio sending it. */
export function checksBody(form: ChecksForm): { body?: Record<string, unknown>; errors: FormErrors } {
  const errors = noErrors();
  const paths = list(form.paths).map((p) => p.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, ''));
  if (paths.some((p) => p.startsWith('/') || p.split('/').includes('..'))) errors.fields['paths'] = 'Each folder or file is inside the tests folder, for example smoke or smoke/status.flow.yaml.';
  if (paths.length > 100) errors.fields['paths'] = 'Choose at most 100 folders or files.';
  const tags = list(form.tags);
  const excludeTags = list(form.excludeTags);
  if (tags.length > 20) errors.fields['tags'] = 'Choose at most 20 tags.';
  if (excludeTags.length > 20) errors.fields['excludeTags'] = 'Choose at most 20 tags.';
  const parallelFlows = parseParallelFlows(form.parallelFlows);
  if (parallelFlows === undefined) errors.fields['parallelFlows'] = PARALLEL_FLOWS_PROBLEM;
  if (Object.keys(errors.fields).length > 0) return { errors };
  const environment = form.environment.trim();
  return {
    body: { ...(paths.length > 0 ? { paths } : {}), tags, excludeTags, environment: environment || null, failFast: form.failFast, parallelFlows },
    errors,
  };
}

/** Puts the API's answers to PUT .../repository/checks next to the field they are about. */
export function checksErrors(status: number, body: unknown): FormErrors {
  const error = (body as { error?: { code?: string; message?: string; details?: { issues?: FieldIssue[] } } }).error;
  const out = noErrors();
  const issues = error?.details?.issues;
  if (status === 400 && Array.isArray(issues) && issues.length > 0) {
    for (const issue of issues) {
      const head = issue.field.split('.')[0] ?? '';
      if (['paths', 'tags', 'excludeTags', 'environment', 'parallelFlows'].includes(head)) out.fields[head] = issue.message;
      else out.general.push(issue.message);
    }
    return out;
  }
  const message = error?.message ?? `The API answered ${status}. Try again.`;
  const code = error?.code ?? '';
  if (code === 'environment_not_found') out.fields['environment'] = message;
  else if (status === 400) out.fields['paths'] = message;
  else out.general.push(message);
  return out;
}

/** One sentence saying what pull request checks do for this project. */
export function checksText(checks: ChecksView | null | undefined, branch: string, provider?: GitProvider | null): string {
  const w = gitWords(provider);
  const requests = `${w.request[0]?.toUpperCase()}${w.request.slice(1)}s`;
  if (!checks) return `Off: ${w.request}s into ${branch} run no tests.`;
  const paths = checks.paths.filter((p) => p !== '.');
  const what = paths.length === 0 ? 'every test' : paths.length === 1 ? `the tests in ${paths[0]}` : `the tests in ${paths.length} folders or files`;
  const tags = checks.tags.length > 0 ? ` tagged ${checks.tags.join(' and ')}` : '';
  const not = checks.excludeTags.length > 0 ? `, not ${checks.excludeTags.join(' or ')}` : '';
  const env = checks.environment ? ` with ${checks.environment}` : ' without an environment';
  const pace = (checks.parallelFlows ?? 1) > 1 ? `, up to ${checks.parallelFlows} at the same time` : '';
  return `${requests} into ${branch} run ${what}${tags}${not}${env}${pace}, and show the result on the ${w.request}.`;
}

/** What the person typed into the link form. */
export interface RepositoryForm {
  /** github, gitlab or bitbucket; GitHub when empty. */
  provider?: string;
  repository: string;
  branch: string;
  path: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * `owner/repo` from what people paste: `acme/tests`, `https://github.com/acme/tests`, `github.com/acme/tests.git`
 * or `git@github.com:acme/tests.git`. On GitLab the owner is the group with its subgroups: `acme/qa/tests` or
 * `https://gitlab.com/acme/qa/tests/-/tree/main` give owner `acme/qa`. Undefined when it is none of those.
 */
export function parseRepository(input: string, provider: GitProvider = 'github'): { owner: string; repo: string } | undefined {
  let s = input.trim();
  s = s.replace(/^git@[^:]+:/, '');
  s = s.replace(/^[a-z]+:\/\/[^/]+\//i, '');
  s = s.replace(/^(www\.)?(git(hub|lab)\.com|bitbucket\.org)\//i, '');
  if (provider === 'gitlab') {
    // A link to a page inside a GitLab project (…/-/tree/main/flows) names the project before the /-/.
    s = s.replace(/\/-(\/.*)?$/, '');
    s = s.replace(/\/+$/, '').replace(/\.git$/, '');
    const parts = s.split('/');
    if (parts.length < 2 || parts.length > 21) return undefined;
    if (parts.some((p) => !NAME.test(p) || p === '.' || p === '..')) return undefined;
    return { owner: parts.slice(0, -1).join('/'), repo: parts[parts.length - 1] as string };
  }
  s = s.replace(/\/+$/, '').replace(/\.git$/, '');
  // A link to a page inside the repository (…/tree/main/flows) still names it in its first two parts.
  const parts = s.split('/');
  if (parts.length < 2) return undefined;
  const [owner, repo] = parts as [string, string];
  if (!NAME.test(owner) || !NAME.test(repo) || repo === '.' || repo === '..') return undefined;
  return { owner, repo };
}

/** The body for PUT .../repository, or the problems that stop the studio sending it. */
export function repositoryBody(form: RepositoryForm): { body?: { provider: GitProvider; owner: string; repo: string; branch?: string; path?: string }; errors: FormErrors } {
  const errors = noErrors();
  const chosen = (form.provider ?? '').trim() || 'github';
  const provider: GitProvider = chosen === 'gitlab' || chosen === 'bitbucket' ? chosen : 'github';
  if (chosen !== 'github' && chosen !== 'gitlab' && chosen !== 'bitbucket') errors.fields['provider'] = 'Choose GitHub, GitLab or Bitbucket.';
  const named = parseRepository(form.repository, provider);
  if (form.repository.trim() === '') errors.fields['repository'] = 'Enter the repository, for example acme/payments-tests.';
  else if (!named) {
    errors.fields['repository'] =
      provider === 'gitlab'
        ? 'Enter the project as group/name, for example acme/payments-tests or acme/qa/payments-tests, or paste its GitLab address.'
        : provider === 'bitbucket'
          ? 'Enter the repository as workspace/name, for example acme/payments-tests, or paste its Bitbucket address.'
          : 'Enter the repository as owner/name, for example acme/payments-tests, or paste its GitHub address.';
  }
  const branch = form.branch.trim();
  if (branch !== '' && (/\s/.test(branch) || branch.includes('..') || branch.startsWith('-'))) {
    errors.fields['branch'] = 'Enter a branch name such as main, or leave it empty for the default branch.';
  }
  const path = form.path.trim().replace(/^\.?\/+/, '').replace(/\/+$/, '');
  if (path.split('/').includes('..')) errors.fields['path'] = 'The folder must be inside the repository, for example flows or tests/flows.';
  if (!named || Object.keys(errors.fields).length > 0) return { errors };
  return { body: { provider, ...named, ...(branch ? { branch } : {}), ...(path ? { path } : {}) }, errors };
}

/** Puts the API's issues for PUT .../repository next to the form's fields (owner and repo share one field). */
export function repositoryErrors(status: number, body: unknown): FormErrors {
  const error = (body as { error?: { code?: string; message?: string; details?: { issues?: FieldIssue[] } } }).error;
  const out = noErrors();
  const issues = error?.details?.issues;
  if (status === 400 && Array.isArray(issues) && issues.length > 0) {
    for (const issue of issues) {
      const head = issue.field.split('.')[0];
      const field = head === 'owner' || head === 'repo' ? 'repository' : head === 'branch' || head === 'path' || head === 'provider' ? head : undefined;
      if (field) out.fields[field] = out.fields[field] ? `${out.fields[field]} ${issue.message}` : issue.message;
      else out.general.push(issue.message);
    }
    return out;
  }
  const message = error?.message ?? `The API answered ${status}. Try again.`;
  // The API's own words say which part was wrong; put them by that field.
  const field = { repository_not_found: 'repository', app_not_installed: 'repository', token_auth: 'repository', github_not_configured: 'provider', gitlab_not_configured: 'provider', bitbucket_not_configured: 'provider', git_host_unknown: 'provider', branch_not_found: 'branch', repository_path_not_found: 'path' }[error?.code ?? ''];
  if (field) out.fields[field] = message;
  else out.general.push(message);
  return out;
}

/** How saving works for a project linked to a Git host (ADR 0031). */
export function fromGitNote(provider?: GitProvider | null): string {
  const w = gitWords(provider);
  return `This project takes its tests from ${w.host}. Saving a change opens a ${w.request} for review (one per person and test, later saves add to it); the project runs the change once it is merged and pulled.`;
}

/** The note for a project linked to GitHub. */
export const FROM_GIT_NOTE = fromGitNote('github');

/** A person's pull request for one test, as the API reports it (ADR 0031). */
export interface PullRequestRef {
  number: number;
  url: string;
  branch: string;
  /** The branch it merges into. */
  base: string;
}

/** What a save said, in one sentence: saved to the folder, or opened or added to a pull request. */
export function savedText(file: string, pr?: PullRequestRef & { opened: boolean }, provider?: GitProvider | null): string {
  if (!pr) return `Saved ${file}.`;
  const name = requestName(pr.number, provider);
  return pr.opened ? `Opened ${name} with your change to ${file}, into ${pr.base}.` : `Added your change to ${file} to ${name}.`;
}

/** The link under a save that opened or added to a request: `Open pull request #7 on GitHub`. */
export const requestLinkText = (number: number, provider?: GitProvider | null): string => `Open ${requestName(number, provider)} on ${gitWords(provider).host}`;

/** The line under the save button. */
export function saveHint(file: string | undefined, linked: { branch: string; provider?: GitProvider } | undefined, pr: PullRequestRef | null | undefined): string {
  const which = file ? ` ${file}` : '';
  if (!linked) return `Saving changes the test file${which} for everyone. It is refused if someone else changed the file since you opened it.`;
  if (pr) return `You are changing your open ${requestName(pr.number, linked.provider)}. Saving adds a commit to it; ${linked.branch} changes only when it is merged.`;
  return `Saving opens a ${gitWords(linked.provider).request} into ${linked.branch} for review; the test${which} changes for everyone only when it is merged.`;
}

/** The steps the AI Author wrote that are still in the draft, to label the pull request (ADR 0031). */
export function aiSteps(written: Record<string, { status: string; model?: string }>, stepIds: string[]): { model: string; steps: string[] } | undefined {
  const steps = stepIds.filter((id) => written[id]?.status === 'compiled');
  if (steps.length === 0) return undefined;
  const model = steps.map((id) => written[id]?.model).find((m): m is string => Boolean(m)) ?? 'the AI Author';
  return { model, steps };
}

/** The first seven characters of a commit, as GitHub shows it. */
export const shortCommit = (sha: string): string => sha.slice(0, 7);

/** `acme/tests`, with the folder when it is not the top: `acme/tests/flows`. */
export function repositoryName(r: Pick<RepositoryView, 'owner' | 'repo' | 'path'>): string {
  return r.path ? `${r.owner}/${r.repo}/${r.path}` : `${r.owner}/${r.repo}`;
}

/** One line for the top of the tests page: where the flows come from. */
export function flowsSource(project: { flowsPath: string; repository?: RepositoryView | null }): { kind: 'folder' | 'git'; text: string } {
  const r = project.repository;
  if (!r) return { kind: 'folder', text: `The flows in ${project.flowsPath}` };
  return { kind: 'git', text: `The flows in ${repositoryName(r)} on ${gitWords(r.provider).host}, branch ${r.branch}, commit ${shortCommit(r.commit)}` };
}
