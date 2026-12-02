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

export type GitHubErrorCode = 'app_auth' | 'app_not_installed' | 'repository_not_found' | 'branch_not_found' | 'github_unreachable' | 'github_error';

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

  private jwtAuth(): string {
    return `Bearer ${appJwt(this.settings.appId, this.key, this.now())}`;
  }

  private async tokenAuth(installationId: string): Promise<string> {
    return `token ${await this.installationToken(installationId)}`;
  }

  private async call(method: string, path: string, authorization: string, what: string, special: Partial<Record<number, () => GitHubError>> = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'chainwright', authorization },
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
      throw new GitHubError('app_auth', `GitHub refused access to ${what}. Give the app read access to repository contents, or check GitHub's rate limit.`);
    }
    throw new GitHubError('github_error', `GitHub answered HTTP ${res.status} when asked for ${what}. Try again shortly.`);
  }
}

const enc = encodeURIComponent;
