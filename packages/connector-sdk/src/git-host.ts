/**
 * What Chainwright asks of a Git host (build plan 24.1a, ADR 0072): reading a linked repository, pulling it, and saving
 * flows as pull requests. GitHub implements it today; GitLab, Bitbucket and Azure Repos follow. The API's repository
 * and save code talks only to this interface.
 */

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

export interface GitHost {
  /** As stored in `projects.repo_provider`, for example `github`. */
  readonly id: string;
  /** As people see it, for example `GitHub`. */
  readonly name: string;
  /** Finds how Chainwright reaches `owner/name` (GitHub: the app installation that covers it), for {@link RepositoryRef.access}. */
  access(owner: string, name: string): Promise<string>;
  repository(repo: RepositoryRef): Promise<RepositoryInfo>;
  /** Where to clone the repository from, and a short-lived token Git sends as a header (never written to disk). */
  clone(repo: RepositoryRef): Promise<{ url: string; token?: string }>;
  /** The commit a branch points at now. */
  branchHead(repo: RepositoryRef, branch: string): Promise<string>;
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
