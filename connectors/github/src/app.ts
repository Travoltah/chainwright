import { createPrivateKey, sign, type KeyObject } from 'node:crypto';

/**
 * Signing in as the Chainwright GitHub App (ADR 0030). The app proves who it is with a short JWT signed by its
 * private key, then asks GitHub for an installation token for the repository's owner; that token reads the
 * repository and expires within an hour. Tokens are kept in memory only, never written anywhere.
 */

export interface GitHubAppSettings {
  /** The app's id, from the app's settings page on GitHub. */
  appId: string;
  /** The app's private key, PEM. */
  privateKey: string;
  /** REST API base, https://api.github.com, or https://<host>/api/v3 for GitHub Enterprise Server. */
  apiUrl: string;
  /** Where repositories are cloned from, https://github.com or https://<host>. */
  gitUrl: string;
}

export type GitHubErrorCode =
  | 'app_auth'
  | 'app_not_installed'
  | 'repository_not_found'
  | 'branch_not_found'
  | 'file_changed'
  | 'status_refused'
  | 'github_unreachable'
  | 'github_error';

/** A GitHub call failed. `status` is what the API answers: 409 for a setup to fix, 502 when GitHub itself failed. */
export class GitHubError extends Error {
  constructor(
    readonly code: GitHubErrorCode,
    message: string,
    readonly status: 409 | 502 = code === 'github_unreachable' || code === 'github_error' ? 502 : 409,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

/** A file on a branch, as the contents API returns it. `sha` is the blob's id, needed to change the file. */
export interface RepositoryFile {
  sha: string;
  content: string;
}

export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
}

/** A commit status's state, as GitHub names it. */
export type CommitState = 'pending' | 'success' | 'failure' | 'error';

export interface RepositoryInfo {
  fullName: string;
  defaultBranch: string;
  private: boolean;
}

type Fetch = typeof fetch;

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/** The app's JWT: valid from a minute ago (clock drift) for nine minutes; GitHub allows ten. */
export function appJwt(appId: string, key: KeyObject | string, now: Date = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 600 - 60, iss: appId }));
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), typeof key === 'string' ? createPrivateKey(key) : key);
  return `${head}.${body}.${b64url(signature)}`;
}

export class GitHubApp {
  private readonly key: KeyObject;
  private readonly apiUrl: string;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    readonly settings: GitHubAppSettings,
    private readonly fetchImpl: Fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    try {
      this.key = createPrivateKey(settings.privateKey);
    } catch {
      throw new GitHubError('app_auth', 'The GitHub App private key could not be read. Download a new private key (.pem) from the app\'s settings page on GitHub and point CW_GITHUB_APP_PRIVATE_KEY_FILE at it.');
    }
    this.apiUrl = settings.apiUrl.replace(/\/+$/, '');
  }

  /** Where `owner/repo` is cloned from. */
  cloneUrl(owner: string, repo: string): string {
    return `${this.settings.gitUrl.replace(/\/+$/, '')}/${owner}/${repo}.git`;
  }

  /** The app itself, to check the app id and key work. */
  async app(): Promise<{ name: string; slug: string }> {
    const res = await this.call('GET', '/app', this.jwtAuth(), 'the app');
    const body = (await res.json()) as { name?: string; slug?: string };
    return { name: body.name ?? 'GitHub App', slug: body.slug ?? '' };
  }

  /** The id of the app's installation that covers `owner/repo`. */
  async installationFor(owner: string, repo: string): Promise<string> {
    const res = await this.call('GET', `/repos/${enc(owner)}/${enc(repo)}/installation`, this.jwtAuth(), `${owner}/${repo}`, {
      404: () =>
        new GitHubError(
          'app_not_installed',
          `The Chainwright GitHub App is not installed on ${owner}/${repo}, or that repository does not exist. Install the app on the repository (on GitHub: the app's page, then Install or Configure) and try again.`,
        ),
    });
    const body = (await res.json()) as { id?: number | string };
    if (body.id === undefined) throw new GitHubError('github_error', `GitHub did not say which installation covers ${owner}/${repo}.`);
    return String(body.id);
  }

  /** An installation token, reused until five minutes before it expires. */
  async installationToken(installationId: string): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expiresAt - 5 * 60_000 > this.now().getTime()) return cached.token;
    const res = await this.call('POST', `/app/installations/${enc(installationId)}/access_tokens`, this.jwtAuth(), 'an installation token', {
      404: () => new GitHubError('app_not_installed', 'The Chainwright GitHub App was uninstalled from this repository\'s owner. Install it again and sync.'),
    });
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (!body.token) throw new GitHubError('github_error', 'GitHub did not return an installation token.');
    const expiresAt = body.expires_at ? Date.parse(body.expires_at) : this.now().getTime() + 60 * 60_000;
    this.tokens.set(installationId, { token: body.token, expiresAt });
    return body.token;
  }

  async repository(owner: string, repo: string, installationId: string): Promise<RepositoryInfo> {
    const res = await this.call('GET', `/repos/${enc(owner)}/${enc(repo)}`, await this.tokenAuth(installationId), `${owner}/${repo}`, {
      404: () => new GitHubError('repository_not_found', `GitHub has no repository ${owner}/${repo} that the app can read. Check the name and that the app is installed on it.`),
    });
    const body = (await res.json()) as { full_name?: string; default_branch?: string; private?: boolean };
    return { fullName: body.full_name ?? `${owner}/${repo}`, defaultBranch: body.default_branch ?? 'main', private: body.private ?? true };
  }

  /** The commit a branch points at now. */
  async branchHead(owner: string, repo: string, branch: string, installationId: string): Promise<string> {
    const res = await this.call('GET', `/repos/${enc(owner)}/${enc(repo)}/branches/${branch.split('/').map(enc).join('/')}`, await this.tokenAuth(installationId), `branch ${branch}`, {
      404: () => new GitHubError('branch_not_found', `${owner}/${repo} has no branch "${branch}". Check the branch name, or leave it out to use the repository's default branch.`),
    });
    const body = (await res.json()) as { commit?: { sha?: string } };
    if (!body.commit?.sha) throw new GitHubError('github_error', `GitHub did not say which commit ${branch} points at.`);
    return body.commit.sha;
  }

  /** A file's text on a branch or commit, or undefined when it is not there. */
  async fileAt(owner: string, repo: string, path: string, ref: string, installationId: string): Promise<RepositoryFile | undefined> {
    let res: Response;
    try {
      res = await this.call('GET', `/repos/${enc(owner)}/${enc(repo)}/contents/${encPath(path)}?ref=${enc(ref)}`, await this.tokenAuth(installationId), `${path} on ${ref}`, {
        404: () => new GitHubError('github_error', 'missing'),
      });
    } catch (err) {
      if (err instanceof GitHubError && err.message === 'missing') return undefined;
      throw err;
    }
    const body = (await res.json()) as { type?: string; sha?: string; content?: string; encoding?: string };
    if (body.type !== 'file' || !body.sha) return undefined;
    return { sha: body.sha, content: Buffer.from(body.content ?? '', body.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') };
  }

  /** Creates `branch` at commit `from`. */
  async createBranch(owner: string, repo: string, branch: string, from: string, installationId: string): Promise<void> {
    await this.call('POST', `/repos/${enc(owner)}/${enc(repo)}/git/refs`, await this.tokenAuth(installationId), `a new branch ${branch}`, {
      422: () => new GitHubError('github_error', `GitHub could not create the branch ${branch} in ${owner}/${repo}; it may exist already. Try again.`),
    }, { ref: `refs/heads/${branch}`, sha: from });
  }

  /**
   * Commits one file to a branch. `sha` is the blob the change is based on (undefined for a new file); when the file
   * changed meanwhile GitHub refuses, and this throws `file_changed`. Returns the new commit.
   */
  async putFile(owner: string, repo: string, change: { path: string; branch: string; content: string; message: string; sha?: string }, installationId: string): Promise<string> {
    const changed = () =>
      new GitHubError('file_changed', `${change.path} changed on GitHub while you were editing it, so your version was not saved. Reload it to see the change, then make yours again.`);
    const res = await this.call('PUT', `/repos/${enc(owner)}/${enc(repo)}/contents/${encPath(change.path)}`, await this.tokenAuth(installationId), `${change.path} on ${change.branch}`, { 409: changed, 422: changed }, {
      message: change.message,
      content: Buffer.from(change.content, 'utf8').toString('base64'),
      branch: change.branch,
      ...(change.sha ? { sha: change.sha } : {}),
    });
    const body = (await res.json()) as { commit?: { sha?: string } };
    if (!body.commit?.sha) throw new GitHubError('github_error', `GitHub did not say which commit saved ${change.path}.`);
    return body.commit.sha;
  }

  async pullRequest(owner: string, repo: string, number: number, installationId: string): Promise<PullRequest | undefined> {
    let res: Response;
    try {
      res = await this.call('GET', `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`, await this.tokenAuth(installationId), `pull request #${number}`, {
        404: () => new GitHubError('github_error', 'missing'),
      });
    } catch (err) {
      if (err instanceof GitHubError && err.message === 'missing') return undefined;
      throw err;
    }
    return pullOf(await res.json());
  }

  async openPullRequest(owner: string, repo: string, pr: { title: string; head: string; base: string; body: string }, installationId: string): Promise<PullRequest> {
    const res = await this.call('POST', `/repos/${enc(owner)}/${enc(repo)}/pulls`, await this.tokenAuth(installationId), `a pull request from ${pr.head}`, {}, pr);
    return pullOf(await res.json());
  }

  /** Adds labels to a pull request; GitHub creates a label the repository does not have yet. */
  async addLabels(owner: string, repo: string, number: number, labels: string[], installationId: string): Promise<void> {
    await this.call('POST', `/repos/${enc(owner)}/${enc(repo)}/issues/${number}/labels`, await this.tokenAuth(installationId), `labels on pull request #${number}`, {}, { labels });
  }

  /**
   * Sets a commit status: the check people see on a pull request. `context` names it (one per project), so a newer
   * status with the same context replaces the older one. GitHub keeps descriptions to 140 characters.
   */
  async setStatus(
    owner: string,
    repo: string,
    sha: string,
    status: { state: CommitState; context: string; description: string; targetUrl?: string },
    installationId: string,
  ): Promise<void> {
    await this.call('POST', `/repos/${enc(owner)}/${enc(repo)}/statuses/${enc(sha)}`, await this.tokenAuth(installationId), `the status of commit ${sha.slice(0, 7)}`, {
      422: () => new GitHubError('status_refused', `GitHub refused the status for commit ${sha.slice(0, 7)} in ${owner}/${repo}; the commit may no longer exist.`),
    }, {
      state: status.state,
      context: status.context,
      description: status.description.length > 140 ? `${status.description.slice(0, 139)}…` : status.description,
      ...(status.targetUrl ? { target_url: status.targetUrl } : {}),
    });
  }

  private jwtAuth(): string {
    return `Bearer ${appJwt(this.settings.appId, this.key, this.now())}`;
  }

  private async tokenAuth(installationId: string): Promise<string> {
    return `token ${await this.installationToken(installationId)}`;
  }

  private async call(method: string, path: string, authorization: string, what: string, special: Partial<Record<number, () => GitHubError>> = {}, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'chainwright',
          authorization,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new GitHubError('github_unreachable', `GitHub could not be reached at ${this.apiUrl} (${why}). Check the network, or CW_GITHUB_API_URL for GitHub Enterprise.`);
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    const own = special[res.status];
    if (own) throw own();
    if (res.status === 401) {
      throw new GitHubError('app_auth', 'GitHub refused the Chainwright app\'s sign-in. Check CW_GITHUB_APP_ID and that CW_GITHUB_APP_PRIVATE_KEY_FILE holds a current private key of that app.');
    }
    if (res.status === 403) {
      throw new GitHubError('app_auth', `GitHub refused access to ${what}. Check the app's repository permissions (Contents, Pull requests and Commit statuses: read and write, see the GitHub guide) and that the change is accepted, or GitHub's rate limit.`);
    }
    throw new GitHubError('github_error', `GitHub answered HTTP ${res.status} when asked for ${what}. Try again shortly.`);
  }
}

const enc = encodeURIComponent;
/** A path inside a repository for a URL: each part encoded, the slashes kept. */
const encPath = (path: string): string => path.split('/').map(enc).join('/');

function pullOf(raw: unknown): PullRequest {
  const body = raw as { number?: number; html_url?: string; state?: string; merged?: boolean; merged_at?: string | null };
  if (typeof body.number !== 'number') throw new GitHubError('github_error', 'GitHub did not say which pull request it meant.');
  return { number: body.number, url: body.html_url ?? '', state: body.state === 'open' ? 'open' : 'closed', merged: body.merged === true || Boolean(body.merged_at) };
}
