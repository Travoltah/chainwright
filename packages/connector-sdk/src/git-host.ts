/**
 * What Chainwright asks of a Git host (build plan 24.1, ADR 0072): reading a linked repository, pulling it, saving
 * flows as pull requests (24.1a), and pull request checks: reading its webhooks and setting commit statuses (24.1b).
 * GitHub implements it today; GitLab, Bitbucket and Azure Repos follow. The API's repository, save and check code
 * talks only to this interface.
 */
import type { WebhookEvent } from './connector.js';
import type { WebhookScheme } from './webhooks.js';


/** A linked repository, as a project stores it. */
export interface RepositoryRef {
  /** The user, organisation or group (GitLab groups may be nested: `acme/qa`). */
  owner: string;
  name: string;
  /**
   * How Chainwright reaches the repository on this host, from {@link GitHost.access}: for GitHub, the id of the app's
   * installation. Never a secret itself.
   */
  access: string;
}

export interface RepositoryInfo {
  fullName: string;
  defaultBranch: string;
  private: boolean;
}

/** A file on a branch or commit. `sha` is what the host needs to change it safely (GitHub: the blob id). */
export interface RepositoryFile {
  sha: string;
  content: string;
}

/** A pull request (GitLab: merge request). */
export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
}

/** A commit status's state. */
export type CommitState = 'pending' | 'success' | 'failure' | 'error';

/** One file committed to a branch. `sha` is the version the change is based on; undefined for a new file. */
export interface FileChange {
  path: string;
  branch: string;
  content: string;
  message: string;
  sha?: string;
}

export interface NewPullRequest {
  title: string;
  /** The branch with the change. */
  head: string;
  /** The branch it merges into. */
  base: string;
  body: string;
}

/** A commit status: the check people see on a pull request. A newer status with the same `context` replaces the older one. */
export interface CommitStatus {
  state: CommitState;
  context: string;
  /** Hosts keep only so much (GitHub: 140 characters); a host cuts it to fit. */
  description: string;
  targetUrl?: string;
}

/** A repository a webhook names, as on the host. */
export interface WebhookRepository {
  owner: string;
  name: string;
}

/** A pull request (merge request) event, in the same words for every host. */
export interface PullRequestEvent {
  number: number;
  title: string;
  url: string;
  author: string | null;
  /** What happened, in the host's own words for messages, for example `opened`, `synchronize` or `labeled`. */
  action: string;
  /** True when the action is one that runs checks: opened, opened again, or new commits. */
  checked: boolean;
  open: boolean;
  /** The commit to test. */
  headSha: string;
  /** The branch it merges into. */
  baseBranch: string;
  /** `owner/name` of the repository the change comes from; null when that fork was deleted. */
  headRepository: string | null;
  /** `owner/name` of the repository it merges into. */
  baseRepository: string;
}

/** What a verified webhook means, read by {@link GitHost.readEvent}. */
export type GitHostEvent =
  | { kind: 'ping' }
  /** `branch` is undefined for a tag, or for a branch that was deleted. */
  | { kind: 'push'; repository: WebhookRepository; branch?: string }
  | { kind: 'pull_request'; repository: WebhookRepository; pullRequest: PullRequestEvent }
  /** An event Chainwright does not act on, with its name. */
  | { kind: 'other'; name: string }
  /**
   * A pull request or push event without what Chainwright needs (repository, number, commit), with the reason, and
   * the repository when it names one.
   */
  | { kind: 'invalid'; reason: string; repository?: WebhookRepository };

export interface GitHost {
  /** As stored in `projects.repo_provider`, for example `github`. */
  readonly id: string;
  /** As people see it, for example `GitHub`. */
  readonly name: string;
  /** Finds how Chainwright reaches `owner/name` (GitHub: the app installation that covers it), for {@link RepositoryRef.access}. */
  access(owner: string, name: string): Promise<string>;
  repository(repo: RepositoryRef): Promise<RepositoryInfo>;
  /**
   * Where to clone the repository from, and a token Git sends as a header (never written to disk), with the user name
   * the host wants with it (GitHub: `x-access-token`, the default; GitLab: `oauth2`).
   */
  clone(repo: RepositoryRef): Promise<{ url: string; token?: string; username?: string }>;
  /** The commit a branch points at now. */
  branchHead(repo: RepositoryRef, branch: string): Promise<string>;
  /**
   * The full id of a commit, for hosts whose webhooks name it by a short hash (Bitbucket, ADR 0074). Hosts whose
   * webhooks carry the full id leave it out.
   */
  commit?(repo: RepositoryRef, ref: string): Promise<string>;
  /** A file's text on a branch or commit, or undefined when it is not there. */
  fileAt(repo: RepositoryRef, path: string, ref: string): Promise<RepositoryFile | undefined>;
  /** Creates `branch` at commit `from`. */
  createBranch(repo: RepositoryRef, branch: string, from: string): Promise<void>;
  /** Commits one file to a branch and returns the commit; throws {@link GIT_HOST_FILE_CHANGED} when the file changed meanwhile. */
  putFile(repo: RepositoryRef, change: FileChange): Promise<string>;
  /** A pull request, or undefined when there is none with that number. */
  pullRequest(repo: RepositoryRef, number: number): Promise<PullRequest | undefined>;
  openPullRequest(repo: RepositoryRef, pr: NewPullRequest): Promise<PullRequest>;
  /** Adds labels, creating any the repository does not have yet. */
  addLabels(repo: RepositoryRef, number: number, labels: string[]): Promise<void>;
  /** Sets a commit status; throws {@link GIT_HOST_STATUS_REFUSED} when the host refuses it for good (the commit is gone). */
  setStatus(repo: RepositoryRef, sha: string, status: CommitStatus): Promise<void>;
  /** How the host signs its webhooks. */
  readonly webhook: WebhookScheme;
  /** Reads a webhook that passed the signature check. */
  readEvent(event: WebhookEvent): GitHostEvent;
}

/** The file changed on the host since the version a change was based on. */
export const GIT_HOST_FILE_CHANGED = 'file_changed';
/** The host refused a commit status, for good (the commit may be gone). */
export const GIT_HOST_STATUS_REFUSED = 'status_refused';

/**
 * A Git host call failed. `code` is what the API answers with (host-specific, such as `app_not_installed`, or one of the
 * shared GIT_HOST_* codes); `status` is 409 for a setup to fix and 502 when the host itself failed.
 */
export class GitHostError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 409 | 502 = 409,
  ) {
    super(message);
    this.name = 'GitHostError';
  }
}
