/**
 * The Jira Cloud REST API calls Chainwright makes (ADR 0033): who the account is, a project and its issue types,
 * searching for an open issue by label, creating an issue, and reading and adding comments. Signs in with the
 * account's email and an API token (basic authentication over HTTPS); the token is read from the secret store when
 * a call is made and never kept.
 */

export interface JiraSettings {
  /** The site, for example https://acme.atlassian.net. */
  site: string;
  /** The Atlassian account the API token belongs to. */
  email: string;
  token: string;
}

export type JiraErrorCode = 'jira_auth' | 'jira_permission' | 'jira_project_not_found' | 'jira_refused' | 'jira_unreachable' | 'jira_error';

/** A Jira call failed. `retry` says whether trying again later can help. */
export class JiraError extends Error {
  constructor(
    readonly code: JiraErrorCode,
    message: string,
    readonly retry: boolean = code === 'jira_unreachable' || code === 'jira_error',
  ) {
    super(message);
    this.name = 'JiraError';
  }
}

/** Atlassian Document Format: the rich text Jira Cloud stores descriptions and comments in. */
export interface AdfDoc {
  type: 'doc';
  version: 1;
  content: unknown[];
}

export interface JiraIssueRef {
  key: string;
  /** Where people open it: <site>/browse/<key>. */
  url: string;
}

type Fetch = typeof fetch;

/**
 * Host names that may be reached over plain HTTP, from CW_JIRA_HTTP_HOSTS (comma-separated), for a local stand-in
 * such as the end-to-end demo's Demo Jira inside Docker Compose. Empty unless set.
 */
export function jiraHttpHosts(value = process.env.CW_JIRA_HTTP_HOSTS): string[] {
  return (value ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * True for a site address Chainwright sends credentials to: HTTPS, or HTTP to this machine (tests) or to a host
 * named in `httpHosts` (CW_JIRA_HTTP_HOSTS by default).
 */
export function isJiraSite(site: string, httpHosts: string[] = jiraHttpHosts()): boolean {
  let u: URL;
  try {
    u = new URL(site);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || httpHosts.includes(u.hostname.toLowerCase()));
}

export class JiraClient {
  private readonly site: string;
  private readonly auth: string;

  constructor(
    settings: JiraSettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!isJiraSite(settings.site)) throw new JiraError('jira_refused', `"${settings.site}" is not a Jira site address Chainwright can use. Use the site's https:// address, for example https://acme.atlassian.net.`, false);
    this.site = settings.site.replace(/\/+$/, '');
    this.auth = `Basic ${Buffer.from(`${settings.email}:${settings.token}`).toString('base64')}`;
  }

  browseUrl(key: string): string {
    return `${this.site}/browse/${encodeURIComponent(key)}`;
  }

  /** The account the token belongs to. */
  async myself(): Promise<{ accountId: string; displayName: string }> {
    const body = (await (await this.call('GET', '/rest/api/3/myself', 'your account')).json()) as { accountId?: string; displayName?: string };
    return { accountId: body.accountId ?? '', displayName: body.displayName ?? 'Jira account' };
  }

  /** A project and the names of its issue types. */
  async project(key: string): Promise<{ key: string; name: string; issueTypes: string[] }> {
    const res = await this.call('GET', `/rest/api/3/project/${encodeURIComponent(key)}`, `project ${key}`, {
      404: () => new JiraError('jira_project_not_found', `Jira has no project with the key ${key} that this account can see. Check the key (the letters before the issue numbers, such as PAY in PAY-12) and the account's access.`, false),
    });
    const body = (await res.json()) as { key?: string; name?: string; issueTypes?: { name?: string; subtask?: boolean }[] };
    return { key: body.key ?? key, name: body.name ?? key, issueTypes: (body.issueTypes ?? []).filter((t) => !t.subtask && t.name).map((t) => t.name as string) };
  }

  /** The newest issue in the project with this label that is not done, with its description. */
  async findOpen(projectKey: string, label: string): Promise<(JiraIssueRef & { description: unknown }) | undefined> {
    const jql = `project = "${projectKey.replace(/"/g, '')}" AND labels = "${label.replace(/"/g, '')}" AND statusCategory != Done ORDER BY created DESC`;
    const res = await this.call('POST', '/rest/api/3/search/jql', 'a search for open issues', {}, { jql, fields: ['description'], maxResults: 1 });
    const body = (await res.json()) as { issues?: { key?: string; fields?: { description?: unknown } }[] };
    const issue = body.issues?.[0];
    return issue?.key ? { key: issue.key, url: this.browseUrl(issue.key), description: issue.fields?.description ?? null } : undefined;
  }

  async createIssue(fields: { projectKey: string; issueType: string; summary: string; description: AdfDoc; labels: string[] }): Promise<JiraIssueRef> {
    const res = await this.call('POST', '/rest/api/3/issue', `a new issue in ${fields.projectKey}`, {}, {
      fields: {
        project: { key: fields.projectKey },
        issuetype: { name: fields.issueType },
        summary: fields.summary.length > 250 ? `${fields.summary.slice(0, 249)}…` : fields.summary,
        description: fields.description,
        labels: fields.labels,
      },
    });
    const body = (await res.json()) as { key?: string };
    if (!body.key) throw new JiraError('jira_error', 'Jira did not say which issue it created.');
    return { key: body.key, url: this.browseUrl(body.key) };
  }

  /** The comments on an issue (the newest 100). */
  async comments(key: string): Promise<unknown[]> {
    const res = await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=100`, `the comments on ${key}`);
    return ((await res.json()) as { comments?: { body?: unknown }[] }).comments?.map((c) => c.body) ?? [];
  }

  async comment(key: string, body: AdfDoc): Promise<void> {
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, `a comment on ${key}`, {}, { body });
  }

  private async call(method: string, path: string, what: string, special: Partial<Record<number, () => JiraError>> = {}, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.site}${path}`, {
        method,
        headers: { accept: 'application/json', authorization: this.auth, 'user-agent': 'chainwright', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new JiraError('jira_unreachable', `Jira could not be reached at ${this.site} (${err instanceof Error ? err.message : String(err)}). Check the site address and the network.`);
    }
    if (res.ok) return res;
    const detail = await res
      .json()
      .then((b: unknown) => {
        const e = b as { errorMessages?: string[]; errors?: Record<string, string> };
        return [...(e.errorMessages ?? []), ...Object.entries(e.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join(' ');
      })
      .catch(() => '');
    const own = special[res.status];
    if (own) throw own();
    if (res.status === 401) throw new JiraError('jira_auth', 'Jira refused the sign-in. Check the account email and that the API token secret holds a current API token of that account.', false);
    if (res.status === 403) throw new JiraError('jira_permission', `The Jira account may not work with ${what}. Give it permission to browse the project, create issues and add comments.${detail ? ` Jira said: ${detail}` : ''}`, false);
    if (res.status === 400 || res.status === 404) throw new JiraError('jira_refused', `Jira refused ${what}${detail ? `: ${detail}` : '.'}`, false);
    if (res.status === 429) throw new JiraError('jira_error', `Jira asked Chainwright to slow down while working on ${what}; it tries again later.`);
    throw new JiraError('jira_error', `Jira answered HTTP ${res.status} for ${what}. It is tried again later.`);
  }
}
