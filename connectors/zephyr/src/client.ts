/**
 * The Zephyr Scale Cloud API v2 calls Chainwright makes (ADR 0054): a project, the project's recent test cycles,
 * adding a test cycle, the executions in a cycle, and adding an execution. Signs in with an API access token
 * (bearer); the token is read from the secret store when a call is made and never kept.
 */

/** Zephyr Scale's API in the US region; EU sites use https://eu.api.zephyrscale.smartbear.com/v2. */
export const ZEPHYR_API_URL = 'https://api.zephyrscale.smartbear.com/v2';

export interface ZephyrSettings {
  /** The API's address, ZEPHYR_API_URL unless the site is in another region. */
  apiUrl: string;
  token: string;
}

export type ZephyrErrorCode = 'zephyr_auth' | 'zephyr_permission' | 'zephyr_not_found' | 'zephyr_refused' | 'zephyr_unreachable' | 'zephyr_error';

/** A Zephyr Scale call failed. `retry` says whether trying again later can help. */
export class ZephyrError extends Error {
  constructor(
    readonly code: ZephyrErrorCode,
    message: string,
    readonly retry: boolean = code === 'zephyr_unreachable' || code === 'zephyr_error',
  ) {
    super(message);
    this.name = 'ZephyrError';
  }
}

/** A test case key, such as PAY-T12. */
export const TEST_CASE_KEY = /^[A-Z][A-Z0-9_]*-T\d+$/;

export interface ZephyrCycle {
  id: number;
  key: string;
  description: string | null;
}

type Fetch = typeof fetch;

/** True for an API address Chainwright sends the token to: HTTPS, or HTTP to this machine (tests and stand-ins). */
export function isZephyrApiUrl(url: string): boolean {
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

/** The case key a test case's address names: .../testcases/PAY-T12/versions/1 is PAY-T12. */
export function caseKeyOf(self: string | undefined): string | undefined {
  return /\/testcases\/([A-Z][A-Z0-9_]*-T\d+)(?:\/|$)/.exec(self ?? '')?.[1];
}

export class ZephyrClient {
  private readonly apiUrl: string;
  private readonly auth: string;

  constructor(
    settings: ZephyrSettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!isZephyrApiUrl(settings.apiUrl)) {
      throw new ZephyrError('zephyr_refused', `"${settings.apiUrl}" is not a Zephyr Scale API address Chainwright can use. Use ${ZEPHYR_API_URL}, or the https:// address of your region.`, false);
    }
    this.apiUrl = settings.apiUrl.replace(/\/+$/, '');
    this.auth = `Bearer ${settings.token}`;
  }

  /** A Jira project Zephyr Scale is enabled for. */
  async project(key: string): Promise<{ id: number; key: string }> {
    const body = (await this.call('GET', `/projects/${encodeURIComponent(key)}`, `project ${key}`, {
      404: () => new ZephyrError('zephyr_not_found', `Zephyr Scale has no project ${key}, or it is not enabled for it. Check the key (the letters before the issue numbers, such as PAY) and that Zephyr Scale is on for the project.`, false),
    })) as { id?: number; key?: string };
    return { id: body.id ?? 0, key: body.key ?? key };
  }

  /** The project's most recent test cycles, at most 50. */
  async recentCycles(projectKey: string): Promise<ZephyrCycle[]> {
    const q = `projectKey=${encodeURIComponent(projectKey)}`;
    const first = (await this.call('GET', `/testcycles?${q}&maxResults=1`, `the test cycles of ${projectKey}`)) as { total?: number };
    const startAt = Math.max(0, (first.total ?? 0) - 50);
    const page = (await this.call('GET', `/testcycles?${q}&startAt=${startAt}&maxResults=50`, `the test cycles of ${projectKey}`)) as { values?: { id: number; key: string; description?: string | null }[] };
    return (page.values ?? []).map((c) => ({ id: c.id, key: c.key, description: c.description ?? null }));
  }

  async addCycle(projectKey: string, cycle: { name: string; description: string }): Promise<ZephyrCycle> {
    const body = (await this.call('POST', '/testcycles', `a new test cycle in ${projectKey}`, {}, {
      projectKey,
      name: cycle.name.length > 255 ? `${cycle.name.slice(0, 254)}…` : cycle.name,
      description: cycle.description,
    })) as { id?: number; key?: string };
    if (!body.key) throw new ZephyrError('zephyr_error', 'Zephyr Scale did not say which test cycle it added.');
    return { id: body.id ?? 0, key: body.key, description: cycle.description };
  }

  /** The test cases that already have an execution in a cycle. */
  async executedCases(cycleKey: string): Promise<Set<string>> {
    const body = (await this.call('GET', `/testexecutions?testCycle=${encodeURIComponent(cycleKey)}&maxResults=1000`, `the executions of ${cycleKey}`)) as {
      values?: { testCase?: { self?: string } }[];
    };
    return new Set((body.values ?? []).map((e) => caseKeyOf(e.testCase?.self)).filter((k): k is string => k !== undefined));
  }

  async addExecution(execution: { projectKey: string; testCaseKey: string; testCycleKey: string; statusName: string; comment: string; executionTime: number }): Promise<void> {
    await this.call('POST', '/testexecutions', `an execution of ${execution.testCaseKey}`, {}, execution);
  }

  private async call(method: string, path: string, what: string, special: Partial<Record<number, () => ZephyrError>> = {}, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: { accept: 'application/json', authorization: this.auth, 'user-agent': 'chainwright', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new ZephyrError('zephyr_unreachable', `Zephyr Scale could not be reached at ${this.apiUrl} (${err instanceof Error ? err.message : String(err)}). Check the API address and the network.`);
    }
    if (res.ok) return res.json().catch(() => ({}));
    const detail = await res
      .json()
      .then((b: unknown) => (b as { message?: string }).message ?? '')
      .catch(() => '');
    const own = special[res.status];
    if (own) throw own();
    if (res.status === 401) throw new ZephyrError('zephyr_auth', 'Zephyr Scale refused the token. Check that the token secret holds a current API access token (Jira, your profile picture, Zephyr API keys).', false);
    if (res.status === 403) throw new ZephyrError('zephyr_permission', `The token's account may not work with ${what}. Give it access to the project in Zephyr Scale.${detail ? ` Zephyr Scale said: ${detail}` : ''}`, false);
    if (res.status === 400 || res.status === 404) throw new ZephyrError('zephyr_refused', `Zephyr Scale refused ${what}${detail ? `: ${detail}` : '.'}`, false);
    if (res.status === 429) throw new ZephyrError('zephyr_error', `Zephyr Scale asked Chainwright to slow down while working on ${what}; it tries again later.`);
    throw new ZephyrError('zephyr_error', `Zephyr Scale answered HTTP ${res.status} for ${what}. It is tried again later.`);
  }
}
