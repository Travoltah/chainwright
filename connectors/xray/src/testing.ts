/**
 * A stand-in for Xray Cloud in tests (no network, no account): the API v2 calls the connector makes, kept in memory.
 * It signs in with a client id and secret, knows some projects and their tests, answers the GraphQL query for recent
 * test executions, imports results, and can be told to fail. Exported as `@chainwright/xray/testing`; not used by the
 * services.
 */
import { createServer } from 'node:http';

export interface FakeXrayExecution {
  key: string;
  projectKey: string;
  summary: string;
  description: string;
  tests: { testKey: string; status: string; comment: string }[];
}

export interface FakeXray {
  /** The API address, http://127.0.0.1:<port>/api/v2. */
  apiUrl: string;
  clientId: string;
  clientSecret: string;
  /** Every request, as "METHOD /path". */
  calls: string[];
  executions(): FakeXrayExecution[];
  /** The next `count` imports answer this HTTP status (for example 503), then work again. */
  failImports(status: number, count?: number): void;
  /** The next import that adds a test execution keeps it but answers 503, as when the answer is lost on the way back. */
  loseNextImportAnswer(): void;
  close(): Promise<void>;
}

const STATUSES = ['TODO', 'EXECUTING', 'PASSED', 'FAILED', 'ABORTED'];

export async function startFakeXray(options: { clientId?: string; clientSecret?: string; projects?: Record<string, string[]> } = {}): Promise<FakeXray> {
  const clientId = options.clientId ?? 'XRAYCLIENTIDFORTESTSONLY';
  const clientSecret = options.clientSecret ?? 'xray-client-secret-for-tests-only';
  const projects = options.projects ?? { PAY: ['PAY-1', 'PAY-2', 'PAY-3'] };
  const token = 'xray-session-token-for-tests-only';
  const executions: FakeXrayExecution[] = [];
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
      const path = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/^\/api\/v2/, '');
      calls.push(`${req.method} ${path}`);
      const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

      if (req.method === 'POST' && path === '/authenticate') {
        if (input['client_id'] !== clientId || input['client_secret'] !== clientSecret) return json(401, { error: 'Authentication failed. Invalid client credentials!' });
        return json(200, token);
      }
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: 'Unauthorized' });

      if (req.method === 'POST' && path === '/graphql') {
        const variables = (input['variables'] ?? {}) as { jql?: string; limit?: number };
        const key = /project = "([^"]+)"/.exec(variables.jql ?? '')?.[1] ?? '';
        if (!projects[key]) return json(200, { errors: [{ message: `Error occurred while executing JQL: The value '${key}' does not exist for the field 'project'.` }], data: { getTestExecutions: null } });
        const mine = executions.filter((e) => e.projectKey === key).reverse();
        const results = mine.slice(0, variables.limit ?? 100).map((e, n) => ({ issueId: String(10_000 + n), jira: { key: e.key, description: e.description } }));
        return json(200, { data: { getTestExecutions: { total: mine.length, results } } });
      }
      if (req.method === 'POST' && path === '/import/execution') {
        if (failing && failing.count > 0) {
          failing.count -= 1;
          return json(failing.status, { error: 'Xray is having a moment.' });
        }
        const info = (input['info'] ?? {}) as Record<string, unknown>;
        const projectKey = String(info['project'] ?? '');
        if (!projects[projectKey]) return json(400, { error: `Error retrieving Project from Jira with key "${projectKey}": project not found.` });
        const tests = (input['tests'] ?? []) as { testKey?: string; status?: string; comment?: string }[];
        for (const t of tests) {
          if (!projects[projectKey]!.includes(String(t.testKey))) return json(400, { error: `Test with key ${String(t.testKey)} not found.` });
          if (!STATUSES.includes(String(t.status))) return json(400, { error: `Status ${String(t.status)} is not valid.` });
        }
        const given = input['testExecutionKey'];
        let execution = given ? executions.find((e) => e.key === given) : undefined;
        if (given && !execution) return json(400, { error: `Test Execution with key ${String(given)} not found.` });
        const added = !execution;
        if (!execution) {
          execution = { key: `${projectKey}-${100 + executions.length + 1}`, projectKey, summary: '', description: '', tests: [] };
          executions.push(execution);
        }
        execution.summary = String(info['summary'] ?? execution.summary);
        execution.description = String(info['description'] ?? execution.description);
        for (const t of tests) {
          const entry = { testKey: String(t.testKey), status: String(t.status), comment: String(t.comment ?? '') };
          const at = execution.tests.findIndex((x) => x.testKey === entry.testKey);
          if (at >= 0) execution.tests[at] = entry;
          else execution.tests.push(entry);
        }
        if (added && loseAnswer) {
          loseAnswer = false;
          return json(503, { error: 'The answer was lost.' });
        }
        return json(200, { id: String(20_000 + executions.indexOf(execution)), key: execution.key, self: `https://acme.atlassian.net/rest/api/2/issue/${20_000 + executions.indexOf(execution)}` });
      }
      json(404, { error: 'Not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  return {
    apiUrl: `http://127.0.0.1:${port}/api/v2`,
    clientId,
    clientSecret,
    calls,
    executions: () => executions.map((e) => ({ ...e, tests: e.tests.map((t) => ({ ...t })) })),
    failImports(status, count = 1) {
      failing = { status, count };
    },
    loseNextImportAnswer() {
      loseAnswer = true;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
