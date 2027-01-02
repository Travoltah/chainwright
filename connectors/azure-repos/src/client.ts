import { GitHostError, type CommitStatus, type FileChange, type NewPullRequest, type PullRequest, type RepositoryFile, type RepositoryInfo } from '@chainwright/connector-sdk';

/**
 * Talking to Azure DevOps' REST API with a personal access token (build plan 24.3d, ADR 0075): Azure DevOps Services
 * (https://dev.azure.com/<organization>) or Azure DevOps Server 2022 or later (https://<server>/<collection>). The
 * token is sent as the password of HTTP Basic authentication and kept in memory only.
 *
 * A repository is `project/repository` within the organization. Chainwright stores the repository's id as its
 * access, and reaches it by id alone, so a repository or project that is renamed keeps working.
 */

export interface AzureReposSettings {
  /** The organization (Services) or collection (Server): https://dev.azure.com/acme. REST calls go under it. */
  url: string;
  /** Where repositories are cloned from, when not {@link url} (tests). */
  gitUrl?: string;
  /** The personal access token, with the Code (read and write) and Code (status) scopes. */
  token: string;
}

export type AzureReposErrorCode =
  | 'token_auth'
  | 'repository_not_found'
  | 'branch_not_found'
  | 'file_changed'
  | 'status_refused'
  | 'azure_devops_unreachable'
  | 'azure_devops_error';

/** An Azure DevOps call failed. `status` is what the API answers: 409 for a setup to fix, 502 when Azure DevOps itself failed. */
export class AzureReposError extends GitHostError {
  declare readonly code: AzureReposErrorCode;

  constructor(code: AzureReposErrorCode, message: string, status: 409 | 502 = code === 'azure_devops_unreachable' || code === 'azure_devops_error' ? 502 : 409) {
    super(code, message, status);
    this.name = 'AzureReposError';
  }
}

type Fetch = typeof fetch;

const enc = encodeURIComponent;

/** The REST API version: Azure DevOps Server 2022 and dev.azure.com both take it. */
export const API_VERSION = '7.0';

/** Azure DevOps' words for a status's state. */
const STATE: Record<CommitStatus['state'], string> = { pending: 'pending', success: 'succeeded', failure: 'failed', error: 'error' };

/**
 * A status context as Azure DevOps keeps it: a genre and a name. `chainwright/payments` is genre `chainwright` and
 * name `payments`; a context without a slash is a name alone.
 */
export function statusContext(context: string): { genre?: string; name: string } {
  const slash = context.indexOf('/');
  if (slash <= 0 || slash === context.length - 1) return { name: context };
  return { genre: context.slice(0, slash), name: context.slice(slash + 1) };
}

/** A commit id in full, as Git writes it. */
const FULL_SHA = /^[0-9a-f]{40}$/i;

const ZERO = '0'.repeat(40);

interface RepositoryBody {
  id?: string;
  name?: string;
  defaultBranch?: string;
  project?: { name?: string; visibility?: string };
}

interface PullRequestBody {
  pullRequestId?: number;
  status?: string;
  repository?: RepositoryBody;
  lastMergeSourceCommit?: { commitId?: string };
}

export class AzureReposClient {
  private readonly baseUrl: string;
  private readonly gitUrl: string;
  private readonly auth: string;

  constructor(
    readonly settings: AzureReposSettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!settings.token.trim()) throw new AzureReposError('token_auth', 'The Azure DevOps personal access token is empty. Point CW_AZURE_DEVOPS_TOKEN_FILE at a file holding one.');
    this.baseUrl = settings.url.replace(/\/+$/, '');
    this.gitUrl = (settings.gitUrl ?? settings.url).replace(/\/+$/, '');
    this.auth = `Basic ${Buffer.from(`:${settings.token}`, 'utf8').toString('base64')}`;
  }

  /** Where `project/repository` is cloned from. */
  cloneUrl(project: string, repository: string): string {
    return `${this.gitUrl}/${enc(project)}/_git/${enc(repository)}`;
  }

  /** A pull request's page. */
  pullRequestUrl(project: string, repository: string, id: number): string {
    return `${this.baseUrl}/${enc(project)}/_git/${enc(repository)}/pullrequest/${id}`;
  }

  /** Who the token acts as, to check that it works. */
  async user(): Promise<{ name: string }> {
    const res = await this.call('GET', '/_apis/connectionData', "the token's user");
    const body = (await res.json()) as { authenticatedUser?: { providerDisplayName?: string; customDisplayName?: string } };
    const who = body.authenticatedUser;
    return { name: who?.customDisplayName ?? who?.providerDisplayName ?? 'Azure DevOps user' };
  }

  /** The repository `project/name` (or by its id): its id, kept as the repository's access, and its default branch. */
  async repository(project: string, key: string): Promise<{ id: string; info: RepositoryInfo }> {
    const what = `${project}/${key}`;
    const res = await this.call('GET', `/${enc(project)}/_apis/git/repositories/${enc(key)}`, what, {
      404: () => new AzureReposError('repository_not_found', `Azure DevOps has no repository ${what} that the token can read. Check the project and repository name, and that the token was made in this organization.`),
    });
    const body = (await res.json()) as RepositoryBody;
    if (!body.id) throw new AzureReposError('azure_devops_error', `Azure DevOps did not say which repository ${what} is.`);
    return {
      id: body.id,
      info: {
        fullName: `${body.project?.name ?? project}/${body.name ?? key}`,
        defaultBranch: (body.defaultBranch ?? 'refs/heads/main').replace(/^refs\/heads\//, ''),
        private: body.project?.visibility !== 'public',
      },
    };
  }

  /** The commit a branch points at now. */
  async branchHead(id: string, branch: string, label: string): Promise<string> {
    const res = await this.call('GET', `${this.repo(id)}/refs?filter=${enc(`heads/${branch}`)}`, `branch ${branch}`);
    const body = (await res.json()) as { value?: { name?: string; objectId?: string }[] };
    // The filter matches the start of a name, so `main` also finds `main-old`; only the exact name counts.
    const ref = body.value?.find((r) => r.name === `refs/heads/${branch}`);
    if (!ref?.objectId) throw new AzureReposError('branch_not_found', `${label} has no branch "${branch}". Check the branch name, or leave it out to use the repository's default branch.`);
    return ref.objectId;
  }

  /** A file's text on a branch or commit, or undefined when it is not there. Its `sha` is the file's blob id. */
  async fileAt(id: string, path: string, ref: string, label: string): Promise<RepositoryFile | undefined> {
    const type = FULL_SHA.test(ref) ? 'commit' : 'branch';
    const query = `path=${enc(`/${path}`)}&versionDescriptor.version=${enc(ref)}&versionDescriptor.versionType=${type}&includeContent=true`;
    const res = await this.raw('GET', `${this.repo(id)}/items?${query}`, `${path} at ${ref}`, {
      404: () => 'missing',
      // A branch that is not there answers 400 ("TF401175"), so it is checked by name first.
      400: () => (type === 'branch' ? 'bad-version' : 'missing'),
    });
    if (res === 'bad-version') {
      await this.branchHead(id, ref, label);
      return undefined;
    }
    if (typeof res === 'string') return undefined;
    const body = (await res.json()) as { objectId?: string; gitObjectType?: string; content?: string };
    // A folder is there too, as a tree; only a file counts.
    if (body.gitObjectType !== 'blob' || !body.objectId) return undefined;
    return { sha: body.objectId, content: body.content ?? '' };
  }

  /** Creates `branch` at commit `from`. */
  async createBranch(id: string, branch: string, from: string, label: string): Promise<void> {
    const failed = () => new AzureReposError('azure_devops_error', `Azure DevOps could not create the branch ${branch} in ${label}; it may exist already. Try again.`);
    const res = await this.call('POST', `${this.repo(id)}/refs`, `a new branch ${branch}`, { 400: failed, 409: failed }, [{ name: `refs/heads/${branch}`, oldObjectId: ZERO, newObjectId: from }]);
    const body = (await res.json()) as { value?: { success?: boolean }[] };
    if (body.value?.[0]?.success !== true) throw failed();
  }

  /**
   * Commits one file to a branch and returns the commit. `sha` is the blob the change is based on (undefined for a
   * new file): when the file changed since, this throws `file_changed`. The push names the branch's head, so Azure
   * DevOps also refuses it when the branch moved in between.
   */
  async putFile(id: string, change: FileChange, label: string): Promise<string> {
    const changed = () =>
      new AzureReposError('file_changed', `${change.path} changed on Azure Repos while you were editing it, so your version was not saved. Reload it to see the change, then make yours again.`);
    const head = await this.branchHead(id, change.branch, label);
    const now = await this.fileAt(id, change.path, head, label);
    if (change.sha ? now?.sha !== change.sha : now !== undefined) throw changed();
    const res = await this.call('POST', `${this.repo(id)}/pushes`, `${change.path} on ${change.branch}`, { 409: changed }, {
      refUpdates: [{ name: `refs/heads/${change.branch}`, oldObjectId: head }],
      commits: [{ comment: change.message, changes: [{ changeType: now ? 'edit' : 'add', item: { path: `/${change.path}` }, newContent: { content: change.content, contentType: 'rawtext' } }] }],
    });
    const body = (await res.json()) as { commits?: { commitId?: string }[]; refUpdates?: { newObjectId?: string }[] };
    const made = body.commits?.[0]?.commitId ?? body.refUpdates?.[0]?.newObjectId;
    return made ?? (await this.branchHead(id, change.branch, label));
  }

  /** A pull request, or undefined when there is none with that number. */
  async pullRequest(id: string, project: string, repository: string, number: number): Promise<PullRequest | undefined> {
    const res = await this.raw('GET', `${this.repo(id)}/pullrequests/${number}`, `pull request ${number}`, { 404: () => 'missing' });
    if (typeof res === 'string') return undefined;
    return this.pullRequestOf((await res.json()) as PullRequestBody, project, repository);
  }

  async openPullRequest(id: string, project: string, repository: string, pr: NewPullRequest): Promise<PullRequest> {
    const res = await this.call('POST', `${this.repo(id)}/pullrequests`, `a pull request from ${pr.head}`, {}, {
      sourceRefName: `refs/heads/${pr.head}`,
      targetRefName: `refs/heads/${pr.base}`,
      title: pr.title,
      // Azure DevOps keeps 4000 characters of a description.
      description: pr.body.length > 4000 ? `${pr.body.slice(0, 3999)}…` : pr.body,
    });
    return this.pullRequestOf((await res.json()) as PullRequestBody, project, repository);
  }

  /** Adds the labels (Azure DevOps calls them tags) a pull request does not have yet; Azure DevOps creates new ones. */
  async addLabels(id: string, number: number, labels: string[]): Promise<void> {
    const path = `${this.repo(id)}/pullRequests/${number}/labels`;
    const res = await this.call('GET', path, `the labels on pull request ${number}`, {
      404: () => new AzureReposError('azure_devops_error', `Azure DevOps has no pull request ${number} to label.`),
    });
    const has = new Set((((await res.json()) as { value?: { name?: string; active?: boolean }[] }).value ?? []).filter((l) => l.active !== false).map((l) => l.name?.toLowerCase()));
    for (const name of new Set(labels)) {
      if (has.has(name.toLowerCase())) continue;
      const added = await this.call('POST', path, `label ${name} on pull request ${number}`, {}, { name });
      await added.body?.cancel().catch(() => undefined);
    }
  }

  /**
   * Sets a status on a commit, and the same status on each open pull request whose source branch is at that commit,
   * which is what a branch policy can require. A newer status with the same context replaces the older one.
   */
  async setStatus(id: string, sha: string, status: CommitStatus, label: string): Promise<void> {
    const body = { state: STATE[status.state], description: status.description, context: statusContext(status.context), ...(status.targetUrl ? { targetUrl: status.targetUrl } : {}) };
    const refused = () => new AzureReposError('status_refused', `Azure DevOps refused the status for commit ${sha.slice(0, 8)} in ${label}; the commit may no longer exist.`);
    const set = await this.call('POST', `${this.repo(id)}/commits/${enc(sha)}/statuses`, `the status of commit ${sha.slice(0, 8)}`, { 404: refused, 400: refused }, body);
    await set.body?.cancel().catch(() => undefined);
    const list = await this.call('GET', `${this.repo(id)}/pullrequests?searchCriteria.status=active&$top=100`, 'the open pull requests');
    const open = (((await list.json()) as { value?: PullRequestBody[] }).value ?? []).filter((p) => p.lastMergeSourceCommit?.commitId?.toLowerCase() === sha.toLowerCase());
    for (const pr of open) {
      const posted = await this.call('POST', `${this.repo(id)}/pullRequests/${pr.pullRequestId}/statuses`, `the status of pull request ${pr.pullRequestId}`, {}, body);
      await posted.body?.cancel().catch(() => undefined);
    }
  }

  private repo(id: string): string {
    return `/_apis/git/repositories/${enc(id)}`;
  }

  /** Azure DevOps' pull request in the shared words: `active` is open; `completed` is closed and merged; `abandoned` is closed. */
  private pullRequestOf(body: PullRequestBody, project: string, repository: string): PullRequest {
    if (typeof body.pullRequestId !== 'number') throw new AzureReposError('azure_devops_error', 'Azure DevOps did not say which pull request it meant.');
    const url = this.pullRequestUrl(body.repository?.project?.name ?? project, body.repository?.name ?? repository, body.pullRequestId);
    return { number: body.pullRequestId, url, state: body.status === 'active' ? 'open' : 'closed', merged: body.status === 'completed' };
  }

  private async call(method: string, path: string, what: string, special: Partial<Record<number, () => AzureReposError>> = {}, body?: unknown): Promise<Response> {
    const res = await this.raw(method, path, what, special, body);
    if (typeof res === 'string') throw new AzureReposError('azure_devops_error', `Azure DevOps could not answer for ${what}.`);
    return res;
  }

  /** One call; `special` maps an HTTP status to an error to throw, or to a marker the caller handles. */
  private async raw<M extends string>(
    method: string,
    path: string,
    what: string,
    special: Partial<Record<number, () => AzureReposError | M>> = {},
    body?: unknown,
  ): Promise<Response | M> {
    let res: Response;
    const url = `${this.baseUrl}${path}${path.includes('?') ? '&' : '?'}api-version=${API_VERSION}`;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'chainwright',
          authorization: this.auth,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // Azure DevOps answers a sign-in page, not 401, to a bad token on some routes unless asked not to.
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new AzureReposError('azure_devops_unreachable', `Azure DevOps could not be reached at ${this.baseUrl} (${why}). Check the network, or CW_AZURE_DEVOPS_URL.`);
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    const own = special[res.status]?.();
    if (typeof own === 'string') return own;
    if (own) throw own;
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
      throw new AzureReposError('token_auth', 'Azure DevOps refused the personal access token. Check that CW_AZURE_DEVOPS_TOKEN_FILE holds a token that has not expired or been revoked, made in this organization.');
    }
    if (res.status === 403) {
      throw new AzureReposError('token_auth', `Azure DevOps refused access to ${what}. The personal access token needs the Code (read and write) and Code (status) scopes.`);
    }
    if (res.status === 404) throw new AzureReposError('repository_not_found', `Azure DevOps found nothing at ${what}. Check that the repository exists and the token can read it.`);
    throw new AzureReposError('azure_devops_error', `Azure DevOps answered HTTP ${res.status} when asked for ${what}. Try again shortly.`);
  }
}
