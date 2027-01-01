import { GitHostError, type CommitStatus, type FileChange, type NewPullRequest, type PullRequest, type RepositoryFile, type RepositoryInfo } from '@chainwright/connector-sdk';

/**
 * Talking to GitLab's REST API (v4) with an access token (build plan 24.2a, ADR 0073): gitlab.com or a self-managed
 * GitLab. A project access token, group access token or personal access token with the `api` scope works. The
 * token is sent as the `PRIVATE-TOKEN` header and kept in memory only.
 *
 * GitLab names a project by its id or its full path (`group/subgroup/name`, URL-encoded); Chainwright stores the
 * numeric id as the repository's access, so a project that is renamed or moved keeps working.
 */

export interface GitLabSettings {
  /** REST API base: https://gitlab.com/api/v4, or https://<host>/api/v4 for a self-managed GitLab. */
  apiUrl: string;
  /** Where projects are cloned from: https://gitlab.com, or https://<host>. */
  gitUrl: string;
  /** The access token (needs the `api` scope). */
  token: string;
}

export type GitLabErrorCode =
  | 'token_auth'
  | 'repository_not_found'
  | 'branch_not_found'
  | 'file_changed'
  | 'status_refused'
  | 'gitlab_unreachable'
  | 'gitlab_error';

/** A GitLab call failed. `status` is what the API answers: 409 for a setup to fix, 502 when GitLab itself failed. */
export class GitLabError extends GitHostError {
  declare readonly code: GitLabErrorCode;

  constructor(code: GitLabErrorCode, message: string, status: 409 | 502 = code === 'gitlab_unreachable' || code === 'gitlab_error' ? 502 : 409) {
    super(code, message, status);
    this.name = 'GitLabError';
  }
}

type Fetch = typeof fetch;

const enc = encodeURIComponent;

/** GitLab's own words for a commit status's state. GitLab has no `error`, so an error shows as failed. */
const STATE: Record<CommitStatus['state'], string> = { pending: 'pending', success: 'success', failure: 'failed', error: 'failed' };

/** GitLab keeps 255 characters of a status description. */
const MAX_DESCRIPTION = 255;

interface ProjectBody {
  id?: number;
  path_with_namespace?: string;
  default_branch?: string | null;
  visibility?: string;
}

interface MergeRequestBody {
  iid?: number;
  web_url?: string;
  state?: string;
}

export class GitLabClient {
  private readonly apiUrl: string;

  constructor(
    readonly settings: GitLabSettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!settings.token.trim()) throw new GitLabError('token_auth', 'The GitLab access token is empty. Point CW_GITLAB_TOKEN_FILE at a file holding a token with the api scope.');
    this.apiUrl = settings.apiUrl.replace(/\/+$/, '');
  }

  /** Where `owner/name` is cloned from; `owner` may be a nested group, `acme/qa`. */
  cloneUrl(owner: string, name: string): string {
    return `${this.settings.gitUrl.replace(/\/+$/, '')}/${owner}/${name}.git`;
  }

  /** Who the token belongs to, to check that it works. */
  async user(): Promise<{ username: string; name: string }> {
    const res = await this.call('GET', '/user', 'the token\'s user');
    const body = (await res.json()) as { username?: string; name?: string };
    return { username: body.username ?? '', name: body.name ?? body.username ?? 'GitLab user' };
  }

  /** The project at `owner/name`: its id (stored as the repository's access) and default branch. */
  async project(ref: { path: string } | { id: string }): Promise<{ id: string; info: RepositoryInfo }> {
    const key = 'path' in ref ? enc(ref.path) : enc(ref.id);
    const what = 'path' in ref ? ref.path : `project ${ref.id}`;
    const res = await this.call('GET', `/projects/${key}`, what, {
      404: () => new GitLabError('repository_not_found', `GitLab has no project ${what} that the token can read. Check the group and project name, and that the token's user or bot is a member of it.`),
    });
    const body = (await res.json()) as ProjectBody;
    if (body.id === undefined) throw new GitLabError('gitlab_error', `GitLab did not say which project ${what} is.`);
    return {
      id: String(body.id),
      info: { fullName: body.path_with_namespace ?? what, defaultBranch: body.default_branch ?? 'main', private: body.visibility !== 'public' },
    };
  }

  /** The commit a branch points at now. */
  async branchHead(id: string, branch: string, label: string): Promise<string> {
    const res = await this.call('GET', `/projects/${enc(id)}/repository/branches/${enc(branch)}`, `branch ${branch}`, {
      404: () => new GitLabError('branch_not_found', `${label} has no branch "${branch}". Check the branch name, or leave it out to use the project's default branch.`),
    });
    const body = (await res.json()) as { commit?: { id?: string } };
    if (!body.commit?.id) throw new GitLabError('gitlab_error', `GitLab did not say which commit ${branch} points at.`);
    return body.commit.id;
  }

  /**
   * A file's text on a branch or commit, or undefined when it is not there. Its `sha` is the last commit that changed
   * it, which GitLab checks when the file is changed (`last_commit_id`).
   */
  async fileAt(id: string, path: string, ref: string): Promise<RepositoryFile | undefined> {
    const res = await this.raw('GET', `/projects/${enc(id)}/repository/files/${enc(path)}?ref=${enc(ref)}`, `${path} on ${ref}`, { 404: () => 'missing' });
    if (typeof res === 'string') return undefined;
    const body = (await res.json()) as { content?: string; encoding?: string; last_commit_id?: string };
    if (!body.last_commit_id) return undefined;
    return { sha: body.last_commit_id, content: Buffer.from(body.content ?? '', body.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') };
  }

  /** Creates `branch` at commit `from`. */
  async createBranch(id: string, branch: string, from: string, label: string): Promise<void> {
    await this.call('POST', `/projects/${enc(id)}/repository/branches`, `a new branch ${branch}`, {
      400: () => new GitLabError('gitlab_error', `GitLab could not create the branch ${branch} in ${label}; it may exist already. Try again.`),
    }, { branch, ref: from });
  }

  /**
   * Commits one file to a branch and returns the commit. `sha` is the last commit that changed the file (undefined for
   * a new file); GitLab refuses when the file changed since, and this throws `file_changed`.
   */
  async putFile(id: string, change: FileChange): Promise<string> {
    const changed = () =>
      new GitLabError('file_changed', `${change.path} changed on GitLab while you were editing it, so your version was not saved. Reload it to see the change, then make yours again.`);
    const res = await this.call('POST', `/projects/${enc(id)}/repository/commits`, `${change.path} on ${change.branch}`, { 400: changed, 409: changed }, {
      branch: change.branch,
      commit_message: change.message,
      actions: [
        {
          action: change.sha ? 'update' : 'create',
          file_path: change.path,
          content: Buffer.from(change.content, 'utf8').toString('base64'),
          encoding: 'base64',
          ...(change.sha ? { last_commit_id: change.sha } : {}),
        },
      ],
    });
    const body = (await res.json()) as { id?: string };
    if (!body.id) throw new GitLabError('gitlab_error', `GitLab did not say which commit saved ${change.path}.`);
    return body.id;
  }

  /** A merge request by its number in the project (`iid`), or undefined when there is none. */
  async mergeRequest(id: string, iid: number): Promise<PullRequest | undefined> {
    const res = await this.raw('GET', `/projects/${enc(id)}/merge_requests/${iid}`, `merge request !${iid}`, { 404: () => 'missing' });
    if (typeof res === 'string') return undefined;
    return mergeRequestOf(await res.json());
  }

  async openMergeRequest(id: string, mr: NewPullRequest): Promise<PullRequest> {
    const res = await this.call('POST', `/projects/${enc(id)}/merge_requests`, `a merge request from ${mr.head}`, {
      409: () => new GitLabError('gitlab_error', `A merge request from ${mr.head} is already open on GitLab.`),
    }, { source_branch: mr.head, target_branch: mr.base, title: mr.title, description: mr.body });
    return mergeRequestOf(await res.json());
  }

  /** Adds labels to a merge request; GitLab creates a label the project does not have yet. */
  async addLabels(id: string, iid: number, labels: string[]): Promise<void> {
    await this.call('PUT', `/projects/${enc(id)}/merge_requests/${iid}`, `labels on merge request !${iid}`, {}, { add_labels: labels.join(',') });
  }

  /**
   * Sets a commit status (a pipeline status in GitLab's words). `context` is its name, so a newer status with the same
   * name replaces the older one. GitLab refuses to set a status it already has; that counts as done.
   */
  async setStatus(id: string, sha: string, status: CommitStatus, label: string): Promise<void> {
    const description = status.description.length > MAX_DESCRIPTION ? `${status.description.slice(0, MAX_DESCRIPTION - 1)}…` : status.description;
    const res = await this.raw('POST', `/projects/${enc(id)}/statuses/${enc(sha)}`, `the status of commit ${sha.slice(0, 8)}`, {
      404: () => new GitLabError('status_refused', `GitLab refused the status for commit ${sha.slice(0, 8)} in ${label}; the commit may no longer exist.`),
      400: () => 'refused',
    }, { state: STATE[status.state], name: status.context, description, ...(status.targetUrl ? { target_url: status.targetUrl } : {}) });
    if (res === 'refused') {
      // GitLab answers 400 "Cannot transition status via :x from :y" when the commit already has this state.
      return;
    }
  }

  private async call(method: string, path: string, what: string, special: Partial<Record<number, () => GitLabError>> = {}, body?: unknown): Promise<Response> {
    const res = await this.raw(method, path, what, special, body);
    if (typeof res === 'string') throw new GitLabError('gitlab_error', `GitLab could not answer for ${what}.`);
    return res;
  }

  /** One call; `special` maps an HTTP status to an error to throw, or to a marker the caller handles. */
  private async raw(
    method: string,
    path: string,
    what: string,
    special: Partial<Record<number, () => GitLabError | 'missing' | 'refused'>> = {},
    body?: unknown,
  ): Promise<Response | 'missing' | 'refused'> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'chainwright',
          'private-token': this.settings.token,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new GitLabError('gitlab_unreachable', `GitLab could not be reached at ${this.apiUrl} (${why}). Check the network, or CW_GITLAB_URL for a self-managed GitLab.`);
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    const own = special[res.status]?.();
    if (own === 'missing' || own === 'refused') return own;
    if (own) throw own;
    if (res.status === 401) {
      throw new GitLabError('token_auth', 'GitLab refused the access token. Check that CW_GITLAB_TOKEN_FILE holds a token that has not expired or been revoked, with the api scope.');
    }
    if (res.status === 403) {
      throw new GitLabError('token_auth', `GitLab refused access to ${what}. The token needs the api scope, and its user or bot needs the Developer role (or higher) on the project.`);
    }
    if (res.status === 404) throw new GitLabError('repository_not_found', `GitLab found nothing at ${what}. Check that the project exists and the token's user or bot is a member of it.`);
    throw new GitLabError('gitlab_error', `GitLab answered HTTP ${res.status} when asked for ${what}. Try again shortly.`);
  }
}

/** GitLab's merge request in the shared words: `opened` and `locked` are open; `merged` is closed and merged. */
function mergeRequestOf(raw: unknown): PullRequest {
  const body = raw as MergeRequestBody;
  if (typeof body.iid !== 'number') throw new GitLabError('gitlab_error', 'GitLab did not say which merge request it meant.');
  const open = body.state === 'opened' || body.state === 'locked';
  return { number: body.iid, url: body.web_url ?? '', state: open ? 'open' : 'closed', merged: body.state === 'merged' };
}
