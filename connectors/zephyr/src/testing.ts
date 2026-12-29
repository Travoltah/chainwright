/**
 * A stand-in for Zephyr Scale Cloud in tests (no network, no account): the API v2 calls the connector makes, kept in
 * memory. It checks the bearer token, knows some projects and their test cases, and can be told to fail.
 * Exported as `@chainwright/zephyr/testing`; not used by the services.
 */
import { createServer } from 'node:http';

export interface FakeZephyrCycle {
  id: number;
  key: string;
  projectKey: string;
  name: string;
  description: string;
  executions: { testCaseKey: string; statusName: string; comment: string; executionTime?: number }[];
}

export interface FakeZephyr {
  /** The API address, http://127.0.0.1:<port>/v2. */
  apiUrl: string;
  token: string;
  /** Every request, as "METHOD /path" without the query. */
  calls: string[];
  cycles(): FakeZephyrCycle[];
  /** The next `count` execution posts answer this HTTP status (for example 503), then work again. */
  failExecutions(status: number, count?: number): void;
  /** The next added cycle is stored but answers 503, as when the answer is lost on the way back. */
  loseNextCycleAnswer(): void;
  close(): Promise<void>;
}

const STATUSES = ['Not Executed', 'In Progress', 'Pass', 'Fail', 'Blocked'];

export async function startFakeZephyr(options: { token?: string; projects?: Record<string, string[]> } = {}): Promise<FakeZephyr> {
  const token = options.token ?? 'zephyr-token-for-tests-only';
  const projects = options.projects ?? { PAY: ['PAY-T1', 'PAY-T2', 'PAY-T3'] };
  const cycles: FakeZephyrCycle[] = [];
  const calls: string[] = [];
  let failing: { status: number; count: number } | undefined;
  let loseAnswer = false;

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const url = new URL(req.url ?? '/', 'http://localhost');
      calls.push(`${req.method} ${url.pathname}`);
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { errorCode: 401, message: 'Unauthorized' });
      const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      const q = url.searchParams;
      const path = url.pathname.replace(/^\/v2/, '');

      const project = /^\/projects\/([^/]+)$/.exec(path)?.[1];
      if (req.method === 'GET' && project) {
        const key = decodeURIComponent(project);
        return projects[key] ? json(200, { id: Object.keys(projects).indexOf(key) + 1, key, enabled: true }) : json(404, { errorCode: 404, message: `Project '${key}' was not found.` });
      }
      if (req.method === 'GET' && path === '/testcycles') {
        const all = cycles.filter((c) => c.projectKey === q.get('projectKey'));
        const startAt = Number(q.get('startAt') ?? 0);
        const max = Number(q.get('maxResults') ?? 10);
        const values = all.slice(startAt, startAt + max);
        return json(200, { startAt, maxResults: max, total: all.length, isLast: startAt + max >= all.length, values: values.map((c) => ({ id: c.id, key: c.key, name: c.name, description: c.description })) });
      }
      if (req.method === 'POST' && path === '/testcycles') {
        const projectKey = String(input['projectKey'] ?? '');
        if (!projects[projectKey]) return json(400, { errorCode: 400, message: `Project '${projectKey}' was not found.` });
        if (!input['name']) return json(400, { errorCode: 400, message: 'name: must not be null' });
        const cycle: FakeZephyrCycle = { id: cycles.length + 1, key: `${projectKey}-R${cycles.length + 1}`, projectKey, name: String(input['name']), description: String(input['description'] ?? ''), executions: [] };
        cycles.push(cycle);
        if (loseAnswer) {
          loseAnswer = false;
          return json(503, { errorCode: 503, message: 'The answer was lost.' });
        }
        return json(201, { id: cycle.id, key: cycle.key, self: `${fake.apiUrl}/testcycles/${cycle.id}` });
      }
      if (req.method === 'GET' && path === '/testexecutions') {
        const cycle = cycles.find((c) => c.key === q.get('testCycle'));
        const values = (cycle?.executions ?? []).map((e, n) => ({ id: n + 1, testCase: { id: n + 1, self: `${fake.apiUrl}/testcases/${e.testCaseKey}/versions/1` }, testExecutionStatus: { id: STATUSES.indexOf(e.statusName) + 1 } }));
        return json(200, { startAt: 0, maxResults: 1000, total: values.length, isLast: true, values });
      }
      if (req.method === 'POST' && path === '/testexecutions') {
        if (failing && failing.count > 0) {
          failing.count -= 1;
          return json(failing.status, { errorCode: failing.status, message: 'Zephyr Scale is having a moment.' });
        }
        const cycle = cycles.find((c) => c.key === input['testCycleKey']);
        if (!cycle) return json(400, { errorCode: 400, message: `Test cycle '${String(input['testCycleKey'])}' was not found.` });
        const caseKey = String(input['testCaseKey'] ?? '');
        if (!projects[cycle.projectKey]?.includes(caseKey)) return json(400, { errorCode: 400, message: `Test case '${caseKey}' was not found.` });
        if (!STATUSES.includes(String(input['statusName']))) return json(400, { errorCode: 400, message: `Status '${String(input['statusName'])}' was not found.` });
        const executionTime = typeof input['executionTime'] === 'number' ? input['executionTime'] : undefined;
        cycle.executions.push({ testCaseKey: caseKey, statusName: String(input['statusName']), comment: String(input['comment'] ?? ''), ...(executionTime !== undefined ? { executionTime } : {}) });
        return json(201, { id: cycle.executions.length, self: `${fake.apiUrl}/testexecutions/${cycle.executions.length}` });
      }
      json(404, { errorCode: 404, message: 'Not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const fake: FakeZephyr = {
    apiUrl: `http://127.0.0.1:${port}/v2`,
    token,
    calls,
    cycles: () => cycles.map((c) => ({ ...c, executions: c.executions.map((e) => ({ ...e })) })),
    failExecutions(status, count = 1) {
      failing = { status, count };
    },
    loseNextCycleAnswer() {
      loseAnswer = true;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  return fake;
}
