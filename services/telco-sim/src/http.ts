/**
 * Telco Sim's HTTP side (ADR 0045):
 *
 * - `POST /api/messages` sends an SMS: `{ from, to, text }`.
 * - `GET /api/messages?to=&since=&now=&limit=` reads the inbox, newest first. `since` and `now` are ISO times or
 *   milliseconds; when the caller sends its own `now`, `since` is moved by the difference between the two clocks.
 * - `GET /` is the inbox page for people; it asks for the token and reads the same API.
 * - `GET /health` needs no token.
 *
 * `/api/*` needs `Authorization: Bearer <token>`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Inbox } from './inbox.js';

export interface HttpOptions {
  inbox: Inbox;
  token: string;
}

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 1600;
const MAX_LIMIT = 500;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'too_large', 'The request body is larger than 64 KB.');
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // reported below
  }
  throw new HttpError(400, 'bad_json', 'Send a JSON object: { "from": "...", "to": "...", "text": "..." }.');
}

function field(body: Record<string, unknown>, name: string, max: number): string {
  const v = body[name];
  const s = typeof v === 'number' ? String(v) : v;
  if (typeof s !== 'string' || !s.trim()) throw new HttpError(400, 'missing_field', `Give ${name}.`);
  if (s.length > max) throw new HttpError(400, 'too_long', `${name} is longer than ${max} characters.`);
  return name === 'text' ? s : s.trim();
}

/** A time from a query: an ISO time or milliseconds since 1970. */
export function parseTime(value: string, name: string): number {
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) throw new HttpError(400, 'bad_time', `${name} must be an ISO time (2026-12-15T09:30:00Z) or milliseconds since 1970.`);
  return ms;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const PAGE_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Inbox · Telco Sim</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/inbox.css"></head>
<body><header>Telco Sim · SMS inbox</header><main>
<p>Every SMS the system under test sent to Telco Sim, newest first. Messages are kept in memory until Telco Sim restarts.</p>
<form id="filters"><label>Inbox token <input id="token" type="password" autocomplete="off"></label>
<label>To number <input id="to" placeholder="all numbers"></label></form>
<p id="status" role="status"></p>
<table><thead><tr><th>Received</th><th>From</th><th>To</th><th>Text</th><th>Via</th></tr></thead><tbody id="rows"></tbody></table>
</main><script src="/inbox.js"></script></body></html>`;

const CSS = `body{font-family:system-ui,sans-serif;margin:0;background:#f4f6f8;color:#1c2733}
header{background:#1e3a5f;color:#fff;padding:12px 24px;font-weight:600}
main{max-width:960px;margin:24px auto;padding:0 16px}
form{display:flex;gap:16px;flex-wrap:wrap}
label{display:flex;flex-direction:column;gap:4px;font-size:14px}
input{padding:8px;width:240px;max-width:100%}
table{border-collapse:collapse;width:100%;background:#fff;margin-top:16px}
th,td{border-bottom:1px solid #d5dde6;padding:8px;text-align:left;vertical-align:top}
td.text{white-space:pre-wrap;word-break:break-word}
#status{color:#4a5a6a}`;

// Text goes in with textContent, never as HTML. The token stays in this tab's session storage.
const SCRIPT = `(function () {
  var token = document.getElementById('token');
  var to = document.getElementById('to');
  var rows = document.getElementById('rows');
  var status = document.getElementById('status');
  token.value = sessionStorage.getItem('telcoSimToken') || '';
  document.getElementById('filters').addEventListener('submit', function (e) { e.preventDefault(); load(); });
  token.addEventListener('change', function () { sessionStorage.setItem('telcoSimToken', token.value); load(); });
  to.addEventListener('input', load);
  function cell(tr, text, cls) { var td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; tr.appendChild(td); }
  function load() {
    if (!token.value) { status.textContent = 'Enter the inbox token (the telco_sim_token secret) to see messages.'; return; }
    var q = '/api/messages?limit=200' + (to.value.trim() ? '&to=' + encodeURIComponent(to.value.trim()) : '');
    fetch(q, { headers: { authorization: 'Bearer ' + token.value } }).then(function (r) {
      if (r.status === 401) { status.textContent = 'Telco Sim refused the token. Check the telco_sim_token secret.'; return null; }
      return r.json();
    }).then(function (body) {
      if (!body) return;
      rows.replaceChildren();
      body.messages.forEach(function (m) {
        var tr = document.createElement('tr');
        cell(tr, new Date(m.receivedAt).toLocaleString()); cell(tr, m.from); cell(tr, m.to); cell(tr, m.text, 'text'); cell(tr, m.via);
        rows.appendChild(tr);
      });
      status.textContent = body.messages.length + ' message(s). Refreshes every 2 seconds.';
    }).catch(function () { status.textContent = 'Could not reach Telco Sim.'; });
  }
  load();
  setInterval(load, 2000);
})();
`;

export function createHttpServer(options: HttpOptions): Server {
  const { inbox } = options;

  const authorize = (req: IncomingMessage): void => {
    const header = req.headers.authorization ?? '';
    const m = /^Bearer (.+)$/.exec(header);
    if (!m?.[1] || !sameSecret(m[1], options.token)) throw new HttpError(401, 'unauthorized', 'Send Authorization: Bearer <token>, the telco_sim_token secret.');
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://telco-sim');
    const route = `${req.method ?? 'GET'} ${url.pathname}`;
    switch (route) {
      case 'GET /health':
        return sendJson(res, 200, { status: 'ok', messages: inbox.size });
      case 'GET /':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...PAGE_HEADERS });
        return void res.end(PAGE);
      case 'GET /inbox.css':
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', ...PAGE_HEADERS });
        return void res.end(CSS);
      case 'GET /inbox.js':
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', ...PAGE_HEADERS });
        return void res.end(SCRIPT);
      case 'POST /api/messages': {
        authorize(req);
        const body = await readJson(req);
        const message = inbox.add({ from: field(body, 'from', 21), to: field(body, 'to', 21), text: field(body, 'text', MAX_TEXT), via: 'http' });
        return sendJson(res, 201, message);
      }
      case 'GET /api/messages': {
        authorize(req);
        const serverNow = inbox.now();
        const q = url.searchParams;
        const limitText = q.get('limit');
        const limit = limitText === null ? 50 : Number(limitText);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new HttpError(400, 'bad_limit', `limit must be a whole number from 1 to ${MAX_LIMIT}.`);
        let since: number | undefined;
        const sinceText = q.get('since');
        if (sinceText) {
          since = parseTime(sinceText, 'since');
          const nowText = q.get('now');
          // The caller's clock may differ from this one; move since onto this clock.
          if (nowText) since += serverNow - parseTime(nowText, 'now');
        }
        const to = q.get('to')?.trim();
        const messages = inbox.list({ ...(to ? { to } : {}), ...(since !== undefined ? { since } : {}), limit });
        return sendJson(res, 200, { now: new Date(serverNow).toISOString(), messages });
      }
      default:
        if (url.pathname === '/api/messages') {
          res.setHeader('allow', 'GET, POST');
          throw new HttpError(405, 'method_not_allowed', 'Use GET to read the inbox or POST to send an SMS.');
        }
        throw new HttpError(404, 'not_found', `Telco Sim has no ${url.pathname}. Its API is /api/messages.`);
    }
  };

  return createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.code, message: e.message });
      console.error(e);
      sendJson(res, 500, { error: 'internal', message: 'Telco Sim failed to answer. Its log has the details.' });
    });
  });
}
