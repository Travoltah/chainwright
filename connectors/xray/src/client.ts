/**
 * The Xray Cloud API v2 calls Chainwright makes (ADR 0055): signing in with an API key (client id and secret),
 * the project's recent test executions (GraphQL), and importing a test execution's results. The client id and
 * secret are read from the secret store when a call is made and never kept; the short-lived token Xray gives back
 * lives only as long as the client.
 */

/** Xray Cloud's API; sites in a region can use https://eu.xray.cloud.getxray.app/api/v2 and the like. */
export const XRAY_API_URL = 'https://xray.cloud.getxray.app/api/v2';

export interface XraySettings {
  /** The API's address, XRAY_API_URL unless the site uses a regional one. */
  apiUrl: string;
  clientId: string;
  clientSecret: string;
}

export type XrayErrorCode = 'xray_auth' | 'xray_permission' | 'xray_not_found' | 'xray_refused' | 'xray_unreachable' | 'xray_error';

/** An Xray call failed. `retry` says whether trying again later can help. */
export class XrayError extends Error {
  constructor(
    readonly code: XrayErrorCode,
    message: string,
    readonly retry: boolean = code === 'xray_unreachable' || code === 'xray_error',
  ) {
    super(message);
    this.name = 'XrayError';
  }
}

/** A Jira issue key, such as PAY-12: how Xray tests and test executions are named. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** Xray Cloud's built-in statuses for a test's result. */
export type XrayStatus = 'PASSED' | 'FAILED' | 'TODO' | 'EXECUTING' | 'ABORTED';

/** A test execution already in Xray: its key, and its description as text (to look for a marker in). */
export interface XrayExecution {
  key: string;
  description: string;
}

/** What `POST /import/execution` takes, in Xray's JSON format. */
export interface XrayImport {
  /** Set to update a test execution an earlier import added; left out to add a new one. */
  testExecutionKey?: string;
  info: { project: string; summary: string; description: string; finishDate: string };
  tests: { testKey: string; status: XrayStatus; comment: string }[];
}

type Fetch = typeof fetch;

/** True for an API address Chainwright sends the API key to: HTTPS, or HTTP to this machine (tests and stand-ins). */
export function isXrayApiUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

const RECENT = `query Recent($jql: String!, $limit: Int!) {
  getTestExecutions(jql: $jql, limit: $limit) { total results { issueId jira(fields: ["key", "description"]) } }
}`;

export class XrayClient {
  private readonly apiUrl: string;
  private token: string | undefined;

  constructor(
    private readonly settings: XraySettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!isXrayApiUrl(settings.apiUrl)) {
      throw new XrayError('xray_refused', `"${settings.apiUrl}" is not an Xray API address Chainwright can use. Use ${XRAY_API_URL}, or the https:// address of your region.`, false);
    }
    this.apiUrl = settings.apiUrl.replace(/\/+$/, '');
  }

  /** Checks the API key and that the Jira project exists for it. */
  async project(key: string): Promise<{ key: string; testExecutions: number }> {
    const data = await this.graphql<{ getTestExecutions?: { total?: number } }>(RECENT, { jql: `project = "${key}"`, limit: 1 }, `project ${key}`, (message) =>
      /project/i.test(message)
        ? new XrayError('xray_not_found', `Xray has no project ${key}. Check the key (the letters before the issue numbers, such as PAY) and that the API key's account can see it. Xray said: ${message}`, false)
        : undefined,
    );
    return { key, testExecutions: data.getTestExecutions?.total ?? 0 };
  }

  /** The project's most recent test executions, at most 100. */
  async recentExecutions(projectKey: string): Promise<XrayExecution[]> {
    const data = await this.graphql<{ getTestExecutions?: { results?: { jira?: { key?: string; description?: unknown } }[] } }>(
      RECENT,
      { jql: `project = "${projectKey}" ORDER BY created DESC`, limit: 100 },
      `the test executions of ${projectKey}`,
    );
    return (data.getTestExecutions?.results ?? [])
      .filter((r) => typeof r.jira?.key === 'string')
      .map((r) => {
        const d = r.jira?.description;
        // Jira gives the description as text or as a document (ADF); either way the marker is in its text.
        return { key: r.jira!.key!, description: typeof d === 'string' ? d : d == null ? '' : JSON.stringify(d) };
      });
  }

  /** Imports results: adds a test execution, or updates the one `testExecutionKey` names. */
  async importExecution(body: XrayImport): Promise<{ key: string }> {
    const out = (await this.call('POST', '/import/execution', `the results for ${body.info.project}`, body)) as { key?: string };
    const key = out.key ?? body.testExecutionKey;
    if (!key) throw new XrayError('xray_error', 'Xray did not say which test execution it imported the results into.');
    return { key };
  }

  private async signIn(): Promise<string> {
    if (this.token) return this.token;
    const token = await this.call('POST', '/authenticate', 'signing in', { client_id: this.settings.clientId, client_secret: this.settings.clientSecret }, true);
    if (typeof token !== 'string' || !token) throw new XrayError('xray_error', 'Xray did not give back a token when signing in.');
    this.token = token;
    return token;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>, what: string, special?: (message: string) => XrayError | undefined): Promise<T> {
    const body = (await this.call('POST', '/graphql', what, { query, variables })) as { data?: T; errors?: { message?: string }[] };
    const message = (body.errors ?? []).map((e) => e.message ?? '').filter(Boolean).join(' ');
    if (message) throw special?.(message) ?? new XrayError('xray_refused', `Xray refused ${what}: ${message}`, false);
    return (body.data ?? {}) as T;
  }

  private async call(method: string, path: string, what: string, body: unknown, signingIn = false): Promise<unknown> {
    let res: Response;
    try {
      const auth = signingIn ? {} : { authorization: `Bearer ${await this.signIn()}` };
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'chainwright', ...auth },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (err instanceof XrayError) throw err;
      throw new XrayError('xray_unreachable', `Xray could not be reached at ${this.apiUrl} (${err instanceof Error ? err.message : String(err)}). Check the API address and the network.`);
    }
    if (res.ok) return res.json().catch(() => ({}));
    const detail = await res
      .json()
      .then((b: unknown) => {
        const o = (b ?? {}) as { error?: unknown; message?: unknown };
        return typeof o.error === 'string' ? o.error : typeof o.message === 'string' ? o.message : '';
      })
      .catch(() => '');
    if (res.status === 401 || (signingIn && res.status === 400)) {
      this.token = undefined;
      throw new XrayError('xray_auth', 'Xray refused the API key. Check that the client id and client secret secrets hold a current Xray API key (Jira, Apps, Xray, API Keys).', false);
    }
    if (res.status === 403) throw new XrayError('xray_permission', `The API key's account may not work with ${what}. Give it access to the project in Jira and Xray.${detail ? ` Xray said: ${detail}` : ''}`, false);
    if (res.status === 400 || res.status === 404) throw new XrayError('xray_refused', `Xray refused ${what}${detail ? `: ${detail}` : '.'}`, false);
    if (res.status === 429) throw new XrayError('xray_error', `Xray asked Chainwright to slow down while working on ${what}; it tries again later.`);
    throw new XrayError('xray_error', `Xray answered HTTP ${res.status} for ${what}. It is tried again later.`);
  }
}
