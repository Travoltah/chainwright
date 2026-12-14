/**
 * Demo Jira: a small local stand-in for Jira Cloud, so the end-to-end demo can file its failure without a Jira
 * account (build plan slice 7.1c). It answers the REST calls Chainwright's Jira connector makes (myself, project,
 * the search for an open issue by label, create issue, comments), with basic authentication, and shows the filed
 * issues as web pages at / and /browse/<key>. Issues are kept in memory, so they are gone after a restart.
 * Not a Jira: only what the connector uses is here.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface DemoJiraIssue {
  key: string;
  summary: string;
  issueType: string;
  /** The description in Atlassian Document Format, as Chainwright sent it. */
  description: unknown;
  labels: string[];
  status: 'To Do' | 'Done';
  created: string;
  comments: { body: unknown; created: string }[];
}

export interface DemoJiraOptions {
  /** The account Chainwright signs in as, with `token`. */
  email: string;
  token: string;
  /** The project key, such as DM in DM-1. Default DM. */
  projectKey?: string;
  projectName?: string;
}

const ISSUE_TYPES = ['Bug', 'Task', 'Story'];

/** The account and project Demo Jira uses unless told otherwise; `npm run demo:seed` links the demo project to them. */
export const DEMO_JIRA_EMAIL = 'chainwright@demo-money.example';
export const DEMO_JIRA_PROJECT = 'DM';

/** The plain text of a document in Atlassian Document Format, paragraph by paragraph. */
export function adfToText(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return typeof doc === 'string' ? doc : '';
  const node = doc as { type?: string; text?: string; content?: unknown[] };
  if (typeof node.text === 'string') return node.text;
  const inner = (node.content ?? []).map(adfToText);
  if (node.type === 'doc' || node.type === 'bulletList' || node.type === 'orderedList') return inner.join('\n');
  if (node.type === 'listItem') return `• ${inner.join(' ')}`;
  if (node.type === 'hardBreak') return '\n';
  return inner.join('');
}

const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A document in Atlassian Document Format as HTML: paragraphs, lists, code and links (http and https only). */
export function adfToHtml(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return typeof doc === 'string' ? `<p>${escape(doc)}</p>` : '';
  const node = doc as { type?: string; text?: string; content?: unknown[]; marks?: { type?: string; attrs?: { href?: unknown } }[] };
  if (typeof node.text === 'string') {
    let out = escape(node.text);
    for (const mark of node.marks ?? []) {
      if (mark.type === 'code') out = `<code>${out}</code>`;
      if (mark.type === 'strong') out = `<strong>${out}</strong>`;
      const href = mark.type === 'link' ? String(mark.attrs?.href ?? '') : '';
      if (/^https?:\/\//.test(href)) out = `<a href="${escape(href)}">${out}</a>`;
    }
    return out;
  }
  const inner = (node.content ?? []).map(adfToHtml).join('');
  switch (node.type) {
    case 'paragraph':
      return `<p>${inner}</p>`;
    case 'bulletList':
      return `<ul>${inner}</ul>`;
    case 'orderedList':
      return `<ol>${inner}</ol>`;
    case 'listItem':
      return `<li>${inner}</li>`;
    case 'codeBlock':
      return `<pre>${inner}</pre>`;
    case 'heading':
      return `<h3>${inner}</h3>`;
    case 'hardBreak':
      return '<br>';
    default:
      return inner;
  }
}

export class DemoJira {
  private readonly issues: DemoJiraIssue[] = [];
  private readonly key: string;
  private readonly name: string;
  private readonly expected: string;

  constructor(private readonly options: DemoJiraOptions) {
    this.key = options.projectKey ?? DEMO_JIRA_PROJECT;
    this.name = options.projectName ?? 'Demo Money';
    this.expected = `Basic ${Buffer.from(`${options.email}:${options.token}`).toString('base64')}`;
  }

  /** The filed issues, oldest first. */
  list(): DemoJiraIssue[] {
    return this.issues.map((i) => ({ ...i, labels: [...i.labels], comments: [...i.comments] }));
  }

  server(): Server {
    return createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => {
        raw += c.toString('utf8');
        if (raw.length > 1_000_000) req.destroy();
      });
      req.on('end', () => {
        try {
          this.handle(req, res, raw);
        } catch {
          this.json(res, 400, { errorMessages: ['The request body is not valid JSON.'] });
        }
      });
    });
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  private html(res: ServerResponse, status: number, title: string, body: string): void {
    res
      .writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
      .end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)} · Demo Jira</title>` +
          '<style>body{font-family:system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;line-height:1.5}' +
          'table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ccc;padding:.4rem;text-align:left}' +
          '.doc{background:#f6f6f6;padding:.2rem 1rem;border-radius:4px}pre{white-space:pre-wrap}.done{color:#2a7a2a}.todo{color:#b25000}</style></head>' +
          `<body><p><a href="/">Demo Jira</a>: a local stand-in for Jira, for the Chainwright demo</p>${body}</body></html>`,
      );
  }

  private handle(req: IncomingMessage, res: ServerResponse, raw: string): void {
    const url = new URL(req.url ?? '/', 'http://demo-jira');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const parts = path.split('/').map((p) => decodeURIComponent(p));
    const method = req.method ?? 'GET';

    if (path === '/health') return this.json(res, 200, { status: 'ok' });

    // Pages for people: the issue list, one issue, and marking it done (as fixing the defect would).
    if (method === 'GET' && path === '/') return this.listPage(res);
    if (parts[1] === 'browse' && parts[2]) {
      const issue = this.issues.find((i) => i.key === parts[2]);
      if (!issue) return this.html(res, 404, 'Not found', `<h1>No issue ${escape(parts[2])}</h1>`);
      if (method === 'POST' && parts[3] === 'done') {
        issue.status = 'Done';
        res.writeHead(303, { location: `/browse/${encodeURIComponent(issue.key)}` }).end();
        return;
      }
      if (method === 'GET' && !parts[3]) return this.issuePage(res, issue);
    }

    if (!path.startsWith('/rest/api/3/')) return this.html(res, 404, 'Not found', '<h1>Not found</h1>');
    if (req.headers.authorization !== this.expected) {
      return this.json(res, 401, { errorMessages: ['Client must be authenticated to access this resource.'] });
    }
    const input = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

    if (method === 'GET' && path === '/rest/api/3/myself') {
      return this.json(res, 200, { accountId: 'demo-qa-bot', displayName: 'Chainwright (demo)', emailAddress: this.options.email });
    }
    if (method === 'GET' && parts[4] === 'project' && parts[5] && !parts[6]) {
      if (parts[5] !== this.key) return this.json(res, 404, { errorMessages: [`No project could be found with key '${parts[5]}'.`] });
      return this.json(res, 200, { key: this.key, name: this.name, issueTypes: ISSUE_TYPES.map((name) => ({ name, subtask: false })) });
    }
    if (method === 'POST' && path === '/rest/api/3/search/jql') {
      const jql = String(input['jql'] ?? '');
      const project = /project = "([^"]+)"/.exec(jql)?.[1];
      const label = /labels = "([^"]+)"/.exec(jql)?.[1];
      const notDone = /statusCategory != Done/.test(jql);
      const found = this.issues
        .filter((i) => project === this.key && (!label || i.labels.includes(label)) && (!notDone || i.status !== 'Done'))
        .reverse()
        .slice(0, Number(input['maxResults'] ?? 50));
      return this.json(res, 200, { issues: found.map((i) => ({ key: i.key, fields: { description: i.description } })) });
    }
    if (method === 'POST' && path === '/rest/api/3/issue') {
      const f = (input['fields'] ?? {}) as { project?: { key?: string }; issuetype?: { name?: string }; summary?: string; description?: unknown; labels?: unknown };
      if (f.project?.key !== this.key) return this.json(res, 400, { errors: { project: 'valid project is required' } });
      if (!ISSUE_TYPES.includes(f.issuetype?.name ?? '')) return this.json(res, 400, { errors: { issuetype: 'Specify a valid issue type' } });
      if (!f.summary) return this.json(res, 400, { errors: { summary: 'You must specify a summary of the issue.' } });
      const issue: DemoJiraIssue = {
        key: `${this.key}-${this.issues.length + 1}`,
        summary: String(f.summary),
        issueType: f.issuetype?.name ?? 'Bug',
        description: f.description ?? null,
        labels: Array.isArray(f.labels) ? f.labels.map(String) : [],
        status: 'To Do',
        created: new Date().toISOString(),
        comments: [],
      };
      this.issues.push(issue);
      return this.json(res, 201, { id: String(this.issues.length), key: issue.key, self: `/rest/api/3/issue/${this.issues.length}` });
    }
    if (parts[4] === 'issue' && parts[5] && parts[6] === 'comment') {
      const issue = this.issues.find((i) => i.key === parts[5]);
      if (!issue) return this.json(res, 404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
      if (method === 'GET') {
        return this.json(res, 200, { comments: [...issue.comments].reverse().map((c, n) => ({ id: String(issue.comments.length - n), body: c.body })) });
      }
      if (method === 'POST') {
        issue.comments.push({ body: input['body'] ?? null, created: new Date().toISOString() });
        return this.json(res, 201, { id: String(issue.comments.length) });
      }
    }
    return this.json(res, 404, { errorMessages: ['Demo Jira does not have this part of the Jira API.'] });
  }

  private listPage(res: ServerResponse): void {
    const rows = [...this.issues]
      .reverse()
      .map(
        (i) =>
          `<tr><td><a href="/browse/${encodeURIComponent(i.key)}">${escape(i.key)}</a></td><td>${escape(i.summary)}</td>` +
          `<td class="${i.status === 'Done' ? 'done' : 'todo'}">${i.status}</td><td>${i.comments.length}</td></tr>`,
      )
      .join('');
    this.html(
      res,
      200,
      `${this.key} issues`,
      `<h1>${escape(this.name)} (${escape(this.key)})</h1>` +
        (rows
          ? `<table><thead><tr><th>Key</th><th>Summary</th><th>Status</th><th>Comments</th></tr></thead><tbody>${rows}</tbody></table>`
          : '<p>No issues yet. A failed Chainwright run of a linked project files one here.</p>'),
    );
  }

  private issuePage(res: ServerResponse, issue: DemoJiraIssue): void {
    const comments = issue.comments
      .map((c) => `<h3>Comment, ${escape(c.created.slice(0, 19).replace('T', ' '))} UTC</h3><div class="doc">${adfToHtml(c.body)}</div>`)
      .join('');
    this.html(
      res,
      200,
      issue.key,
      `<h1>${escape(issue.key)}: ${escape(issue.summary)}</h1>` +
        `<p>${escape(issue.issueType)} · <span class="${issue.status === 'Done' ? 'done' : 'todo'}">${issue.status}</span> · ` +
        `labels: ${issue.labels.map(escape).join(', ') || 'none'}</p>` +
        (issue.status === 'Done' ? '' : `<form method="post" action="/browse/${encodeURIComponent(issue.key)}/done"><button>Mark as done</button></form>`) +
        `<h2>Description</h2><div class="doc">${adfToHtml(issue.description)}</div>` +
        (comments ? `<h2>Comments</h2>${comments}` : ''),
    );
  }
}
