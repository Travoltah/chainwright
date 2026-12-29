/**
 * The TestRail API v2 calls Chainwright makes (ADR 0053): who the account is, a project and a suite, the project's
 * recent test runs, adding a test run for some cases, and adding results for cases. Signs in with the account's
 * email and an API key (basic authentication over HTTPS); the key is read from the secret store when a call is made
 * and never kept.
 */

export interface TestRailSettings {
  /** The site, for example https://acme.testrail.io. */
  site: string;
  /** The TestRail account the API key belongs to. */
  email: string;
  key: string;
}

export type TestRailErrorCode = 'testrail_auth' | 'testrail_permission' | 'testrail_not_found' | 'testrail_refused' | 'testrail_unreachable' | 'testrail_error';

/** A TestRail call failed. `retry` says whether trying again later can help. */
export class TestRailError extends Error {
  constructor(
    readonly code: TestRailErrorCode,
    message: string,
    readonly retry: boolean = code === 'testrail_unreachable' || code === 'testrail_error',
  ) {
    super(message);
    this.name = 'TestRailError';
  }
}

/** TestRail's built-in result statuses. */
export const TESTRAIL_STATUS = { passed: 1, blocked: 2, untested: 3, retest: 4, failed: 5 } as const;

export interface TestRailRun {
  id: number;
  /** Where people open it. */
  url: string;
  description: string | null;
}

type Fetch = typeof fetch;

/** True for a site address Chainwright sends credentials to: HTTPS, or HTTP to this machine (tests and stand-ins). */
export function isTestRailSite(site: string): boolean {
  let u: URL;
  try {
    u = new URL(site);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

/** A case id as people write it, `C123` or `123`, as a number; undefined when it is not one. */
export function caseIdOf(ref: string | number): number | undefined {
  const m = /^\s*C?(\d{1,10})\s*$/i.exec(String(ref));
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export class TestRailClient {
  private readonly site: string;
  private readonly auth: string;

  constructor(
    settings: TestRailSettings,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!isTestRailSite(settings.site)) {
      throw new TestRailError('testrail_refused', `"${settings.site}" is not a TestRail address Chainwright can use. Use the site's https:// address, for example https://acme.testrail.io.`, false);
    }
    this.site = settings.site.replace(/\/+$/, '');
    this.auth = `Basic ${Buffer.from(`${settings.email}:${settings.key}`).toString('base64')}`;
  }

  runUrl(id: number): string {
    return `${this.site}/index.php?/runs/view/${id}`;
  }

  /** The account the key belongs to. */
  async user(email: string): Promise<{ id: number; name: string }> {
    const body = (await this.call('GET', `get_user_by_email&email=${encodeURIComponent(email)}`, 'your account')) as { id?: number; name?: string };
    return { id: body.id ?? 0, name: body.name ?? email };
  }

  /** A project, and whether it keeps its cases in several suites (suite mode 3), which needs a suite id. */
  async project(id: number): Promise<{ id: number; name: string; multipleSuites: boolean }> {
    const body = (await this.call('GET', `get_project/${id}`, `project ${id}`, {
      400: () => new TestRailError('testrail_not_found', `TestRail has no project ${id} that this account can see. The project id is the number in the project's address (index.php?/projects/overview/<id>).`, false),
    })) as { id?: number; name?: string; suite_mode?: number };
    return { id: body.id ?? id, name: body.name ?? `Project ${id}`, multipleSuites: body.suite_mode === 3 };
  }

  /** A suite, with the project it belongs to. */
  async suite(id: number): Promise<{ id: number; name: string; projectId: number }> {
    const body = (await this.call('GET', `get_suite/${id}`, `suite ${id}`, {
      400: () => new TestRailError('testrail_not_found', `TestRail has no suite ${id} that this account can see. The suite id is the number after S in the suite's id, such as 4 in S4.`, false),
    })) as { id?: number; name?: string; project_id?: number };
    return { id: body.id ?? id, name: body.name ?? `Suite ${id}`, projectId: body.project_id ?? 0 };
  }

  /** The project's test runs created since a time (Unix seconds), newest first, at most 250. */
  async runsSince(projectId: number, createdAfter: number): Promise<TestRailRun[]> {
    const body = (await this.call('GET', `get_runs/${projectId}&created_after=${Math.floor(createdAfter)}`, `the test runs of project ${projectId}`)) as
      | { runs?: { id: number; url?: string; description?: string | null }[] }
      | { id: number; url?: string; description?: string | null }[];
    // TestRail 6.7 and later page the list; older versions answer the array itself.
    const runs = Array.isArray(body) ? body : (body.runs ?? []);
    return runs.map((r) => ({ id: r.id, url: r.url ?? this.runUrl(r.id), description: r.description ?? null }));
  }

  /** Adds a test run with only these cases. */
  async addRun(projectId: number, run: { suiteId: number | null; name: string; description: string; caseIds: number[] }): Promise<TestRailRun> {
    const body = (await this.call('POST', `add_run/${projectId}`, `a new test run in project ${projectId}`, {}, {
      ...(run.suiteId !== null ? { suite_id: run.suiteId } : {}),
      name: run.name.length > 250 ? `${run.name.slice(0, 249)}…` : run.name,
      description: run.description,
      include_all: false,
      case_ids: run.caseIds,
    })) as { id?: number; url?: string };
    if (!body.id) throw new TestRailError('testrail_error', 'TestRail did not say which test run it added.');
    return { id: body.id, url: body.url ?? this.runUrl(body.id), description: run.description };
  }

  /** The results already in a test run, as case ids. */
  async resultCases(runId: number): Promise<Set<number>> {
    const body = (await this.call('GET', `get_tests/${runId}`, `the tests of run ${runId}`)) as
      | { tests?: { case_id: number; status_id: number }[] }
      | { case_id: number; status_id: number }[];
    const tests = Array.isArray(body) ? body : (body.tests ?? []);
    return new Set(tests.filter((t) => t.status_id !== TESTRAIL_STATUS.untested).map((t) => t.case_id));
  }

  async addResults(runId: number, results: { caseId: number; statusId: number; comment: string; elapsed?: string }[]): Promise<void> {
    await this.call('POST', `add_results_for_cases/${runId}`, `results for run ${runId}`, {}, {
      results: results.map((r) => ({ case_id: r.caseId, status_id: r.statusId, comment: r.comment, ...(r.elapsed ? { elapsed: r.elapsed } : {}) })),
    });
  }

  private async call(method: string, endpoint: string, what: string, special: Partial<Record<number, () => TestRailError>> = {}, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.site}/index.php?/api/v2/${endpoint}`, {
        method,
        headers: { accept: 'application/json', authorization: this.auth, 'user-agent': 'chainwright', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new TestRailError('testrail_unreachable', `TestRail could not be reached at ${this.site} (${err instanceof Error ? err.message : String(err)}). Check the site address and the network.`);
    }
    if (res.ok) return res.json().catch(() => ({}));
    const detail = await res
      .json()
      .then((b: unknown) => (b as { error?: string }).error ?? '')
      .catch(() => '');
    const own = special[res.status];
    if (own) throw own();
    if (res.status === 401) throw new TestRailError('testrail_auth', 'TestRail refused the sign-in. Check the account email, that the API key secret holds a current API key of that account, and that the API is enabled (Administration, Site Settings, API).', false);
    if (res.status === 403) throw new TestRailError('testrail_permission', `The TestRail account may not work with ${what}. Give it access to the project and permission to add test runs and results.${detail ? ` TestRail said: ${detail}` : ''}`, false);
    if (res.status === 400 || res.status === 404) throw new TestRailError('testrail_refused', `TestRail refused ${what}${detail ? `: ${detail}` : '.'}`, false);
    if (res.status === 429) throw new TestRailError('testrail_error', `TestRail asked Chainwright to slow down while working on ${what}; it tries again later.`);
    throw new TestRailError('testrail_error', `TestRail answered HTTP ${res.status} for ${what}. It is tried again later.`);
  }
}
