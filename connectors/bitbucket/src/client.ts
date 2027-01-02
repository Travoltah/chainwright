import { createHash } from 'node:crypto';
import { GitHostError, type CommitStatus, type FileChange, type NewPullRequest, type PullRequest, type RepositoryFile, type RepositoryInfo } from '@chainwright/connector-sdk';

/**
 * Talking to Bitbucket Cloud's REST API (2.0) with an access token (build plan 24.3a, ADR 0074). A repository,
 * project or workspace access token works; it is sent as a bearer token and kept in memory only, and Git sends it
 * with the user name `x-token-auth`.
 *
 * Bitbucket names a repository by `workspace/slug` or by `workspace/{uuid}`. Chainwright stores the repository's
 * UUID as its access, so a repository that is renamed keeps working.
 */

export interface BitbucketSettings {
  /** REST API base: https://api.bitbucket.org/2.0. */
  apiUrl: string;
  /** Where repositories are cloned from and shown: https://bitbucket.org. */
  gitUrl: string;
  /** The access token (repository, project or workspace), with the repository and pull request write scopes. */
  token: string;
}

export type BitbucketErrorCode =
  | 'token_auth'
  | 'repository_not_found'
  | 'branch_not_found'
  | 'commit_not_found'
  | 'file_changed'
  | 'status_refused'
  | 'bitbucket_unreachable'
  | 'bitbucket_error';

/** A Bitbucket call failed. `status` is what the API answers: 409 for a setup to fix, 502 when Bitbucket itself failed. */
export class BitbucketError extends GitHostError {
  declare readonly code: BitbucketErrorCode;

  constructor(code: BitbucketErrorCode, message: string, status: 409 | 502 = code === 'bitbucket_unreachable' || code === 'bitbucket_error' ? 502 : 409) {
    super(code, message, status);
    this.name = 'BitbucketError';
  }
}

type Fetch = typeof fetch;

const enc = encodeURIComponent;

/** Bitbucket's words for a commit status's state. A run that could not finish blocks merging, as a failure does. */
const STATE: Record<CommitStatus['state'], string> = { pending: 'INPROGRESS', success: 'SUCCESSFUL', failure: 'FAILED', error: 'FAILED' };

/** Bitbucket keeps a build status's key to 40 characters; longer contexts keep their start and a hash of the whole. */
export function statusKey(context: string): string {
  if (context.length <= 40) return context;
  return `${context.slice(0, 31)}-${createHash('sha256').update(context).digest('hex').slice(0, 8)}`;
}

/** The description line that carries a pull request's labels; Bitbucket has no labels of its own. */
export const LABELS_LINE = /^Labels: (.*)$/m;

/** The labels named on a pull request description's `Labels:` line. */
export function labelsIn(description: string): string[] {
  const line = LABELS_LINE.exec(description)?.[1] ?? '';
  return line.split(',').map((l) => l.trim()).filter(Boolean);
}

/** A commit id in full, as Git writes it. */
const FULL_SHA = /^[0-9a-f]{40}$/i;

const MAX_DESCRIPTION = 255;

interface RepositoryBody {
  uuid?: string;
  full_name?: string;
  is_private?: boolean;
  mainbranch?: { name?: string } | null;
}

interface PullRequestBody {
  id?: number;
  state?: string;
  description?: string;
  links?: { html?: { href?: string } };
}

export class BitbucketClient {
  private readonly apiUrl: string;
  private readonly webUrl: string;

  constructor(
    readonly settings: BitbucketSettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!settings.token.trim()) throw new BitbucketError('token_auth', 'The Bitbucket access token is empty. Point CW_BITBUCKET_TOKEN_FILE at a file holding an access token.');
    this.apiUrl = settings.apiUrl.replace(/\/+$/, '');
    this.webUrl = settings.gitUrl.replace(/\/+$/, '');
  }

  /** Where `workspace/slug` is cloned from. */
  cloneUrl(workspace: string, slug: string): string {
    return `${this.webUrl}/${workspace}/${slug}.git`;
  }

  /**
   * Who the token acts as, to check that it works. Access tokens act as a bot user; a token that may not read it
   * still works for repositories, so a refusal to read the user is not a failure.
   */
  async user(): Promise<{ name: string } | undefined> {
    const res = await this.raw('GET', '/user', "the token's user", { 403: () => 'missing' });
    if (typeof res === 'string') return undefined;
    const body = (await res.json()) as { display_name?: string; nickname?: string; username?: string };
    return { name: body.display_name ?? body.nickname ?? body.username ?? 'Bitbucket user' };
  }

  /** The repository `workspace/slug` (or `workspace/{uuid}`): its UUID, kept as the repository's access, and its default branch. */
  async repository(workspace: string, key: string): Promise<{ uuid: string; info: RepositoryInfo }> {
    const what = `${workspace}/${key}`;
    const res = await this.call('GET', this.repo(workspace, key), what, {
      404: () => new BitbucketError('repository_not_found', `Bitbucket has no repository ${what} that the token can read. Check the workspace and repository name, and that the access token was made for that repository, its project or its workspace.`),
    });
    const body = (await res.json()) as RepositoryBody;
    if (!body.uuid) throw new BitbucketError('bitbucket_error', `Bitbucket did not say which repository ${what} is.`);
    return { uuid: body.uuid, info: { fullName: body.full_name ?? what, defaultBranch: body.mainbranch?.name ?? 'main', private: body.is_private !== false } };
  }

  /** The commit a branch points at now. */
  async branchHead(workspace: string, key: string, branch: string, label: string): Promise<string> {
    const res = await this.call('GET', `${this.repo(workspace, key)}/refs/branches/${enc(branch)}`, `branch ${branch}`, {
      404: () => new BitbucketError('branch_not_found', `${label} has no branch "${branch}". Check the branch name, or leave it out to use the repository's main branch.`),
    });
    const body = (await res.json()) as { target?: { hash?: string } };
    if (!body.target?.hash) throw new BitbucketError('bitbucket_error', `Bitbucket did not say which commit ${branch} points at.`);
    return body.target.hash;
  }

  /** The full id of a commit named by a short hash, as Bitbucket's webhooks do; `commit_not_found` when there is none. */
  async commit(workspace: string, key: string, ref: string, label: string): Promise<string> {
    const res = await this.call('GET', `${this.repo(workspace, key)}/commit/${enc(ref)}?fields=hash`, `commit ${ref}`, {
      404: () => new BitbucketError('commit_not_found', `${label} has no commit ${ref}. It may have been removed by a force push; push the pull request again.`),
    });
    const body = (await res.json()) as { hash?: string };
    if (!body.hash) throw new BitbucketError('bitbucket_error', `Bitbucket did not say which commit ${ref} is.`);
    return body.hash;
  }

  /**
   * A file's text on a branch or commit, or undefined when it is not there. Its `sha` is the last commit that changed
   * it, which {@link putFile} checks before it saves a change.
   */
  async fileAt(workspace: string, key: string, path: string, ref: string, label: string): Promise<RepositoryFile | undefined> {
    // Bitbucket reads a branch name with a slash in it as part of the path, so a branch is read at its commit.
    const commit = FULL_SHA.test(ref) ? ref : await this.branchHead(workspace, key, ref, label);
    const src = `${this.repo(workspace, key)}/src/${commit}/${encodePath(path)}`;
    // A folder has a listing at the same address; only a file counts.
    const meta = await this.raw('GET', `${src}?format=meta`, `${path} at ${ref}`, { 404: () => 'missing' });
    if (typeof meta === 'string') return undefined;
    if (((await meta.json()) as { type?: string }).type !== 'commit_file') return undefined;
    const file = await this.call('GET', src, `${path} at ${ref}`);
    const content = await file.text();
    const sha = await this.lastChange(workspace, key, path, commit);
    return { sha: sha ?? commit, content };
  }

  /** The last commit at or before `commit` that changed `path`. */
  private async lastChange(workspace: string, key: string, path: string, commit: string): Promise<string | undefined> {
    const res = await this.raw('GET', `${this.repo(workspace, key)}/filehistory/${commit}/${encodePath(path)}?pagelen=1&fields=values.commit.hash`, `the history of ${path}`, { 404: () => 'missing' });
    if (typeof res === 'string') return undefined;
    const body = (await res.json()) as { values?: { commit?: { hash?: string } }[] };
    return body.values?.[0]?.commit?.hash;
  }

  /** Creates `branch` at commit `from`. */
  async createBranch(workspace: string, key: string, branch: string, from: string, label: string): Promise<void> {
    await this.call('POST', `${this.repo(workspace, key)}/refs/branches`, `a new branch ${branch}`, {
      400: () => new BitbucketError('bitbucket_error', `Bitbucket could not create the branch ${branch} in ${label}; it may exist already. Try again.`),
    }, { name: branch, target: { hash: from } });
  }

  /**
   * Commits one file to a branch and returns the commit. `sha` is the last commit that changed the file (undefined for
   * a new file): when the file changed since, this throws `file_changed`. The commit names the branch's head as its
   * parent, so Bitbucket also refuses it when the branch moved in between.
   */
  async putFile(workspace: string, key: string, change: FileChange, label: string): Promise<string> {
    const changed = () =>
      new BitbucketError('file_changed', `${change.path} changed on Bitbucket while you were editing it, so your version was not saved. Reload it to see the change, then make yours again.`);
    const head = await this.branchHead(workspace, key, change.branch, label);
    const now = await this.fileAt(workspace, key, change.path, head, label);
    if (change.sha ? now?.sha !== change.sha : now !== undefined) throw changed();
    const form = new FormData();
    form.set(change.path, new Blob([change.content], { type: 'text/plain' }), change.path.split('/').pop());
    form.set('message', change.message);
    form.set('branch', change.branch);
    form.set('parents', head);
    const res = await this.call('POST', `${this.repo(workspace, key)}/src`, `${change.path} on ${change.branch}`, { 409: changed }, form);
    const location = res.headers.get('location') ?? '';
    await res.body?.cancel().catch(() => undefined);
    const made = /\/commit\/([0-9a-f]{40})/i.exec(location)?.[1];
    return made ?? (await this.branchHead(workspace, key, change.branch, label));
  }

  /** A pull request, or undefined when there is none with that number. */
  async pullRequest(workspace: string, key: string, id: number): Promise<PullRequest | undefined> {
    const body = await this.pullRequestBody(workspace, key, id);
    return body ? pullRequestOf(body) : undefined;
  }

  async openPullRequest(workspace: string, key: string, pr: NewPullRequest): Promise<PullRequest> {
    const res = await this.call('POST', `${this.repo(workspace, key)}/pullrequests`, `a pull request from ${pr.head}`, {}, {
      title: pr.title,
      description: pr.body,
      source: { branch: { name: pr.head } },
      destination: { branch: { name: pr.base } },
    });
    return pullRequestOf((await res.json()) as PullRequestBody);
  }

  /** Adds labels to the pull request's `Labels:` line, adding the line when there is none. */
  async addLabels(workspace: string, key: string, id: number, labels: string[]): Promise<void> {
    const body = await this.pullRequestBody(workspace, key, id);
    if (!body) throw new BitbucketError('bitbucket_error', `Bitbucket has no pull request #${id} to label.`);
    const description = body.description ?? '';
    const all = [...new Set([...labelsIn(description), ...labels])];
    const line = `Labels: ${all.join(', ')}`;
    const next = LABELS_LINE.test(description) ? description.replace(LABELS_LINE, line) : `${description.replace(/\s+$/, '')}${description.trim() ? '\n\n' : ''}${line}`;
    if (next === description) return;
    await this.call('PUT', `${this.repo(workspace, key)}/pullrequests/${id}`, `labels on pull request #${id}`, {}, { description: next });
  }

  /**
   * Sets a commit (build) status. Its key is the context, so a newer status with the same context replaces the older
   * one. Bitbucket needs a link, so a status without one links to the commit.
   */
  async setStatus(workspace: string, key: string, sha: string, status: CommitStatus, label: string): Promise<void> {
    const description = status.description.length > MAX_DESCRIPTION ? `${status.description.slice(0, MAX_DESCRIPTION - 1)}…` : status.description;
    await this.call('POST', `${this.repo(workspace, key)}/commit/${enc(sha)}/statuses/build`, `the status of commit ${sha.slice(0, 8)}`, {
      404: () => new BitbucketError('status_refused', `Bitbucket refused the status for commit ${sha.slice(0, 8)} in ${label}; the commit may no longer exist.`),
    }, {
      key: statusKey(status.context),
      name: status.context,
      state: STATE[status.state],
      description,
      url: status.targetUrl ?? `${this.webUrl}/${label}/commits/${sha}`,
    });
  }

  private repo(workspace: string, key: string): string {
    return `/repositories/${enc(workspace)}/${enc(key)}`;
  }

  private async pullRequestBody(workspace: string, key: string, id: number): Promise<PullRequestBody | undefined> {
    const res = await this.raw('GET', `${this.repo(workspace, key)}/pullrequests/${id}`, `pull request #${id}`, { 404: () => 'missing' });
    if (typeof res === 'string') return undefined;
    return (await res.json()) as PullRequestBody;
  }

  private async call(method: string, path: string, what: string, special: Partial<Record<number, () => BitbucketError>> = {}, body?: unknown): Promise<Response> {
    const res = await this.raw(method, path, what, special, body);
    if (typeof res === 'string') throw new BitbucketError('bitbucket_error', `Bitbucket could not answer for ${what}.`);
    return res;
  }

  /** One call; `special` maps an HTTP status to an error to throw, or to a marker the caller handles. */
  private async raw(
    method: string,
    path: string,
    what: string,
    special: Partial<Record<number, () => BitbucketError | 'missing'>> = {},
    body?: unknown,
  ): Promise<Response | 'missing'> {
    let res: Response;
    const form = body instanceof FormData;
    try {
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'chainwright',
          authorization: `Bearer ${this.settings.token}`,
          ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: form ? body : JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new BitbucketError('bitbucket_unreachable', `Bitbucket could not be reached at ${this.apiUrl} (${why}). Check the network, or CW_BITBUCKET_API_URL.`);
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    const own = special[res.status]?.();
    if (own === 'missing') return own;
    if (own) throw own;
    if (res.status === 401) {
      throw new BitbucketError('token_auth', 'Bitbucket refused the access token. Check that CW_BITBUCKET_TOKEN_FILE holds a token that has not expired or been revoked.');
    }
    if (res.status === 403) {
      throw new BitbucketError('token_auth', `Bitbucket refused access to ${what}. The access token needs the repository write and pull request write scopes on that repository.`);
    }
    if (res.status === 404) throw new BitbucketError('repository_not_found', `Bitbucket found nothing at ${what}. Check that the repository exists and the access token covers it.`);
    throw new BitbucketError('bitbucket_error', `Bitbucket answered HTTP ${res.status} when asked for ${what}. Try again shortly.`);
  }
}

/** A path in a URL, each part encoded but the slashes kept. */
const encodePath = (path: string): string => path.split('/').map(enc).join('/');

/** Bitbucket's pull request in the shared words: `OPEN` is open; `MERGED` is closed and merged; `DECLINED` and `SUPERSEDED` are closed. */
function pullRequestOf(body: PullRequestBody): PullRequest {
  if (typeof body.id !== 'number') throw new BitbucketError('bitbucket_error', 'Bitbucket did not say which pull request it meant.');
  return { number: body.id, url: body.links?.html?.href ?? '', state: body.state === 'OPEN' ? 'open' : 'closed', merged: body.state === 'MERGED' };
}
