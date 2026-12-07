/**
 * A stand-in for Jira Cloud in tests (no network, no account): the REST calls the connector makes, kept in memory.
 * It checks basic authentication, understands the one JQL query the connector sends, and can be told to fail.
 * Exported as `@chainwright/jira/testing`; not used by the services.
 */
import { createServer } from 'node:http';

export interface FakeIssue {
  key: string;
  project: string;
  issueType: string;
  summary: string;
  description: unknown;
  labels: string[];
  /** `To Do`, or `Done` after `resolve`. */
  status: 'To Do' | 'Done';
  comments: unknown[];
}

export interface FakeJira {
  /** The site address, http://127.0.0.1:<port>. */
  site: string;
  email: string;
  token: string;
  /** Every request, as "METHOD /path". */
  calls: string[];
  issues(): FakeIssue[];
  /** Moves an issue to Done, as fixing the defect would. */
  resolve(key: string): void;
  /** The next `count` issue creations answer this HTTP status (for example 503), then work again. */
  failCreates(status: number, count?: number): void;
  /** The next issue creation is stored but answers 503, as when the answer is lost on the way back. */
  loseNextCreateAnswer(): void;
  close(): Promise<void>;
}

/** The plain text inside a document in Atlassian Document Format, for assertions. */
export function adfText(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return '';
  const node = doc as { text?: string; content?: unknown[]; type?: string };
  const own = typeof node.text === 'string' ? node.text : '';
  const inner = (node.content ?? []).map(adfText).join(node.type === 'doc' || node.type === 'bulletList' ? '\n' : '');
  return own + inner;
}

export async function startFakeJira(options: { projects?: Record<string, { name: string; issueTypes?: string[] }>; email?: string; token?: string } = {}): Promise<FakeJira> {
  const email = options.email ?? 'qa-bot@acme.example';
  const token = options.token ?? 'jira-token-for-tests-only';
  const projects = options.projects ?? { PAY: { name: 'Payments' } };
  const issues: FakeIssue[] = [];
  const calls: string[] = [];
  let failing: { status: number; count: number } | undefined;
  let loseAnswer = false;
  const expected = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      calls.push(`${req.method} ${url.pathname}`);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== expected) return json(401, { errorMessages: ['Client must be authenticated to access this resource.'] });
      const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      const parts = url.pathname.split('/').map(decodeURIComponent);

      if (req.method === 'GET' && url.pathname === '/rest/api/3/myself') return json(200, { accountId: 'acc-1', displayName: 'QA Bot', emailAddress: email });
      if (req.method === 'GET' && parts[4] === 'project' && parts[5]) {
        const p = projects[parts[5]];
        if (!p) return json(404, { errorMessages: [`No project could be found with key '${parts[5]}'.`] });
        return json(200, { key: parts[5], name: p.name, issueTypes: [...(p.issueTypes ?? ['Bug', 'Task', 'Story']).map((name) => ({ name, subtask: false })), { name: 'Sub-task', subtask: true }] });
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/search/jql') {
        const jql = String(input['jql'] ?? '');
        const project = /project = "([^"]+)"/.exec(jql)?.[1];
        const label = /labels = "([^"]+)"/.exec(jql)?.[1];
        const notDone = /statusCategory != Done/.test(jql);
        const found = issues
          .filter((i) => i.project === project && (!label || i.labels.includes(label)) && (!notDone || i.status !== 'Done'))
          .reverse()
          .slice(0, Number(input['maxResults'] ?? 50));
        return json(200, { issues: found.map((i) => ({ key: i.key, fields: { description: i.description } })) });
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
        if (failing && failing.count > 0) {
          failing.count -= 1;
          return json(failing.status, { errorMessages: ['Jira is having a moment.'] });
        }
        const f = (input['fields'] ?? {}) as { project?: { key?: string }; issuetype?: { name?: string }; summary?: string; description?: unknown; labels?: string[] };
        const key = f.project?.key ?? '';
        const p = projects[key];
        if (!p) return json(400, { errors: { project: 'valid project is required' } });
        if (!(p.issueTypes ?? ['Bug', 'Task', 'Story']).includes(f.issuetype?.name ?? '')) return json(400, { errors: { issuetype: 'Specify a valid issue type' } });
        if (!f.summary) return json(400, { errors: { summary: 'You must specify a summary of the issue.' } });
        const issue: FakeIssue = { key: `${key}-${issues.filter((i) => i.project === key).length + 1}`, project: key, issueType: f.issuetype?.name ?? '', summary: f.summary, description: f.description ?? null, labels: f.labels ?? [], status: 'To Do', comments: [] };
        issues.push(issue);
        if (loseAnswer) {
          loseAnswer = false;
          return json(503, { errorMessages: ['The answer was lost.'] });
        }
        return json(201, { id: String(issues.length), key: issue.key, self: `${fake.site}/rest/api/3/issue/${issues.length}` });
      }
      if (parts[4] === 'issue' && parts[5] && parts[6] === 'comment') {
        const issue = issues.find((i) => i.key === parts[5]);
        if (!issue) return json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
        if (req.method === 'GET') return json(200, { comments: [...issue.comments].reverse().map((body, n) => ({ id: String(n + 1), body })) });
        if (req.method === 'POST') {
          issue.comments.push(input['body']);
          return json(201, { id: String(issue.comments.length) });
        }
      }
      json(404, { errorMessages: ['Not found'] });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const fake: FakeJira = {
    site: `http://127.0.0.1:${port}`,
    email,
    token,
    calls,
    issues: () => issues.map((i) => ({ ...i, comments: [...i.comments], labels: [...i.labels] })),
    resolve(key) {
      const issue = issues.find((i) => i.key === key);
      if (!issue) throw new Error(`No fake issue ${key}`);
      issue.status = 'Done';
    },
    failCreates(status, count = 1) {
      failing = { status, count };
    },
    loseNextCreateAnswer() {
      loseAnswer = true;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  return fake;
}
