/**
 * A stand-in for TestRail in tests (no network, no account): the API v2 calls the connector makes, kept in memory.
 * It checks basic authentication, knows some projects, suites and cases, and can be told to fail.
 * Exported as `@chainwright/testrail/testing`; not used by the services.
 */
import { createServer } from 'node:http';

export interface FakeTestRailRun {
  id: number;
  projectId: number;
  suiteId: number | null;
  name: string;
  description: string;
  caseIds: number[];
  createdOn: number;
  results: { caseId: number; statusId: number; comment: string; elapsed?: string }[];
}

export interface FakeTestRail {
  /** The site address, http://127.0.0.1:<port>. */
  site: string;
  email: string;
  key: string;
  /** Every request, as "METHOD endpoint" (the part after api/v2/, without query values). */
  calls: string[];
  runs(): FakeTestRailRun[];
  /** The next `count` result posts answer this HTTP status (for example 503), then work again. */
  failResults(status: number, count?: number): void;
  /** The next added run is stored but answers 503, as when the answer is lost on the way back. */
  loseNextRunAnswer(): void;
  close(): Promise<void>;
}

export interface FakeTestRailOptions {
  email?: string;
  key?: string;
  /** Projects by id, with their suites (one suite: suite mode 1; several: mode 3) and the cases in each suite. */
  projects?: Record<number, { name: string; suites: Record<number, number[]> }>;
}

export async function startFakeTestRail(options: FakeTestRailOptions = {}): Promise<FakeTestRail> {
  const email = options.email ?? 'qa-bot@acme.example';
  const key = options.key ?? 'testrail-key-for-tests-only';
  const projects = options.projects ?? { 1: { name: 'Payments', suites: { 1: [101, 102, 103, 104] } } };
  const runs: FakeTestRailRun[] = [];
  const calls: string[] = [];
  let failing: { status: number; count: number } | undefined;
  let loseAnswer = false;
  const expected = `Basic ${Buffer.from(`${email}:${key}`).toString('base64')}`;
  const suiteOf = (id: number) => Object.entries(projects).flatMap(([p, v]) => Object.entries(v.suites).map(([s, cases]) => ({ projectId: Number(p), id: Number(s), cases }))).find((s) => s.id === id);

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const url = new URL(req.url ?? '/', 'http://localhost');
      // TestRail's addresses are index.php?/api/v2/<endpoint>&name=value.
      const query = decodeURIComponent(url.search.slice(1));
      if (url.pathname !== '/index.php' || !query.startsWith('/api/v2/')) return json(404, { error: 'Not found' });
      const [endpoint = '', ...pairs] = query.slice('/api/v2/'.length).split('&');
      const params = Object.fromEntries(pairs.map((p) => p.split('=') as [string, string]));
      const [name = '', idText = ''] = endpoint.split('/');
      const id = Number(idText);
      calls.push(`${req.method} ${name}`);
      if (req.headers.authorization !== expected) return json(401, { error: 'Authentication failed: invalid or missing user/password or session cookie.' });
      if (req.headers['content-type'] !== 'application/json') return json(400, { error: 'Content-Type header missing (use Content-Type: application/json)' });
      const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

      if (req.method === 'GET' && name === 'get_user_by_email') {
        return params['email'] === email ? json(200, { id: 7, name: 'QA Bot', email }) : json(400, { error: 'Field :email is not a valid user.' });
      }
      if (req.method === 'GET' && name === 'get_project') {
        const p = projects[id];
        if (!p) return json(400, { error: 'Field :project_id is not a valid or accessible project.' });
        return json(200, { id, name: p.name, suite_mode: Object.keys(p.suites).length > 1 ? 3 : 1, url: `${fake.site}/index.php?/projects/overview/${id}` });
      }
      if (req.method === 'GET' && name === 'get_suite') {
        const s = suiteOf(id);
        if (!s) return json(400, { error: 'Field :suite_id is not a valid test suite.' });
        return json(200, { id, name: `Suite ${id}`, project_id: s.projectId });
      }
      if (req.method === 'GET' && name === 'get_runs') {
        const after = Number(params['created_after'] ?? 0);
        const found = runs.filter((r) => r.projectId === id && r.createdOn >= after).reverse();
        return json(200, { offset: 0, limit: 250, size: found.length, runs: found.map((r) => ({ id: r.id, name: r.name, description: r.description, url: `${fake.site}/index.php?/runs/view/${r.id}` })) });
      }
      if (req.method === 'POST' && name === 'add_run') {
        const p = projects[id];
        if (!p) return json(400, { error: 'Field :project_id is not a valid or accessible project.' });
        const suites = Object.keys(p.suites).map(Number);
        const suiteId = typeof input['suite_id'] === 'number' ? input['suite_id'] : suites.length === 1 ? (suites[0] ?? null) : null;
        if (suiteId === null || !p.suites[suiteId]) return json(400, { error: 'Field :suite_id is a required field.' });
        const caseIds = (input['case_ids'] ?? []) as number[];
        const unknown = caseIds.filter((c) => !p.suites[suiteId]?.includes(c));
        if (unknown.length > 0) return json(400, { error: `Field :case_ids contains one or more invalid case IDs: ${unknown.join(', ')}.` });
        if (!input['name']) return json(400, { error: 'Field :name is a required field.' });
        const run: FakeTestRailRun = { id: runs.length + 1, projectId: id, suiteId, name: String(input['name']), description: String(input['description'] ?? ''), caseIds, createdOn: Math.floor(Date.now() / 1000), results: [] };
        runs.push(run);
        if (loseAnswer) {
          loseAnswer = false;
          return json(503, { error: 'The answer was lost.' });
        }
        return json(200, { id: run.id, name: run.name, description: run.description, url: `${fake.site}/index.php?/runs/view/${run.id}` });
      }
      if (req.method === 'GET' && name === 'get_tests') {
        const run = runs.find((r) => r.id === id);
        if (!run) return json(400, { error: 'Field :run_id is not a valid test run.' });
        const status = (c: number) => [...run.results].reverse().find((r) => r.caseId === c)?.statusId ?? 3;
        return json(200, { offset: 0, limit: 250, size: run.caseIds.length, tests: run.caseIds.map((c) => ({ case_id: c, status_id: status(c) })) });
      }
      if (req.method === 'POST' && name === 'add_results_for_cases') {
        if (failing && failing.count > 0) {
          failing.count -= 1;
          return json(failing.status, { error: 'TestRail is having a moment.' });
        }
        const run = runs.find((r) => r.id === id);
        if (!run) return json(400, { error: 'Field :run_id is not a valid test run.' });
        const results = (input['results'] ?? []) as { case_id: number; status_id: number; comment?: string; elapsed?: string }[];
        const outside = results.filter((r) => !run.caseIds.includes(r.case_id));
        if (outside.length > 0) return json(400, { error: `Field :results cannot be added: case ${outside[0]?.case_id} is not in the test run.` });
        for (const r of results) run.results.push({ caseId: r.case_id, statusId: r.status_id, comment: r.comment ?? '', ...(r.elapsed ? { elapsed: r.elapsed } : {}) });
        return json(200, results.map((r, n) => ({ id: n + 1, status_id: r.status_id })));
      }
      json(404, { error: `Unknown method ${name}.` });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const fake: FakeTestRail = {
    site: `http://127.0.0.1:${port}`,
    email,
    key,
    calls,
    runs: () => runs.map((r) => ({ ...r, caseIds: [...r.caseIds], results: r.results.map((x) => ({ ...x })) })),
    failResults(status, count = 1) {
      failing = { status, count };
    },
    loseNextRunAnswer() {
      loseAnswer = true;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  return fake;
}
