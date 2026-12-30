/**
 * Stand-ins for the studio end-to-end test, on one local port:
 * - the LLM gateway (POST /v1/complete): answers the AI Author like a model would, for the cash-out sentences the
 *   test types, so CI needs no model key; it asks one question when the portal step does not say which page;
 * - the core banking API (POST /cash-out, GET /transactions/:id) and the agent portal (GET /portal), the system
 *   the written test runs against. `failNext` makes the core API report the next transaction as Pending.
 */
import { createServer } from 'node:http';

const QUESTION = 'Which page of the agent portal shows the transaction?';

/** The step the Author writes for one intent, as YAML text (without id and channel). */
function stepFor(intent, ids) {
  if (/withdraw/i.test(intent)) {
    const agent = /agent\s*(\d{4,})/i.exec(intent)?.[1] ?? '40211';
    return {
      status: 'compiled',
      step_yaml: [
        'request:',
        '  method: POST',
        '  url: "${env.coreApi}/cash-out"',
        `  body: { msisdn: "254700000001", agent: "${agent}", amount: 500 }`,
        'extract:',
        '  txId: body.transactionId',
        'assert:',
        '  status: 200',
        '  body.status: Completed',
        '',
      ].join('\n'),
      questions: [],
      notes: `Withdraws 500 at agent ${agent} and notes the transaction id.`,
      confidence: 0.9,
    };
  }
  const withdraw = ids.withdraw ?? 'withdraw';
  if (/portal/i.test(intent)) {
    if (!/\/portal|transaction page/i.test(intent)) return { status: 'needs_info', step_yaml: '', questions: [QUESTION], notes: 'The portal has several pages.', confidence: 0.3 };
    return {
      status: 'compiled',
      step_yaml: [
        'actions:',
        `  - goto: "/portal?tx=\${${withdraw}.txId}"`,
        '  - expect: { target: { testId: status }, text: Completed }',
        '',
      ].join('\n'),
      questions: [],
      notes: 'Opens the portal page for the transaction.',
      confidence: 0.7,
    };
  }
  return {
    status: 'compiled',
    step_yaml: ['request:', `  url: "\${env.coreApi}/transactions/\${${withdraw}.txId}"`, 'assert:', '  status: 200', '  body.status: Completed', '  body.amount: 500', ''].join('\n'),
    questions: [],
    notes: 'Reads the transaction by the id the first step noted.',
    confidence: 0.85,
  };
}

/** Starts the stand-ins on a free port. */
export async function startStandIns({ gatewayToken }) {
  const transactions = new Map();
  const ids = {};
  // Agent sign-ins are held until the test calls letGo(), so a test can look at a run while it holds a pool row.
  // signInButton: the label of the sign-in page's button; a test renames it to see a run heal (build plan 12.3e).
  const state = { authorCalls: 0, failNext: false, held: [], echoed: [], signInButton: 'Log in', letGo: () => state.held.splice(0).forEach((answer) => answer()) };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.method === 'POST' && url.pathname === '/v1/complete') {
        if (req.headers.authorization !== `Bearer ${gatewayToken}`) return json(401, { error: { code: 'auth', message: 'Wrong gateway token.' } });
        state.authorCalls += 1;
        const request = JSON.parse(raw);
        const text = String(request.messages?.at(-1)?.content ?? '');
        const id = /^ {2}id: (\S+)$/m.exec(text)?.[1] ?? 'step';
        const intent = /^ {2}intent: (.*)$/m.exec(text)?.[1] ?? '';
        if (/withdraw/i.test(intent)) ids.withdraw = id;
        return json(200, { text: JSON.stringify(stepFor(intent, ids)), stop: 'end', provider: 'stand-in', model: 'stand-in-author', usage: { inputTokens: 1, outputTokens: 1 } });
      }
      if (req.method === 'POST' && url.pathname === '/cash-out') {
        const body = JSON.parse(raw || '{}');
        const id = `TX${9000 + transactions.size + 1}`;
        const status = state.failNext ? 'Pending' : 'Completed';
        state.failNext = false;
        transactions.set(id, { transactionId: id, status, amount: body.amount, agent: body.agent });
        // The cash-out answer always says Completed; only reading the transaction shows the truth.
        return json(200, { transactionId: id, status: 'Completed' });
      }
      // Records the values tests send, so a test can check that a rerun sent the same generated values.
      const echo = /^\/echo\/(\w+)$/.exec(url.pathname);
      if (echo) {
        state.echoed.push(echo[1]);
        return json(200, { value: echo[1] });
      }
      const login = /^\/agent-login\/(\w+)$/.exec(url.pathname);
      if (login) {
        state.held.push(() => json(200, { agent: login[1], signedIn: true }));
        return;
      }
      const tx = /^\/transactions\/(\w+)$/.exec(url.pathname);
      if (tx) {
        const found = transactions.get(tx[1]);
        return found ? json(200, found) : json(404, { error: 'No such transaction' });
      }
      if (url.pathname === '/sign-in') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(
          `<!doctype html><title>Agent portal</title><h1>Agent sign-in</h1>` +
            `<form aria-label="Agent login" onsubmit="event.preventDefault(); document.getElementById('done').textContent = 'Signed in'">` +
            `<label>Agent ID <input name="agent"></label><button type="submit">${state.signInButton}</button></form><p id="done"></p>`,
        );
      }
      if (url.pathname === '/record-me') {
        // Fixed positions, so the e2e can click the recording's picture at known points (build plan 17.2b).
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(
          `<!doctype html><title>Notes</title><style>body{margin:0;font:16px sans-serif} *{box-sizing:border-box}` +
            `label{position:absolute;left:20px;top:20px} input{position:absolute;left:80px;top:16px;width:300px;height:32px}` +
            `button{position:absolute;left:20px;top:70px;width:160px;height:40px}</style>` +
            `<label for="note">Note</label><input id="note"><button onclick="document.querySelector('#out').textContent = 'Saved: ' + document.querySelector('#note').value">Save note</button>` +
            `<p id="out" style="position:absolute;top:120px;left:20px"></p>`,
        );
      }
      if (url.pathname === '/portal') {
        const found = transactions.get(url.searchParams.get('tx') ?? '');
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(
          `<!doctype html><title>Agent portal</title><h1>Agent portal</h1>${
            found ? `<table><tr><th>Reference</th><th>Status</th></tr><tr><td>${found.transactionId}</td><td data-testid="status">${found.status}</td></tr></table>` : '<p>No such transaction</p>'
          }`,
        );
      }
      json(404, { error: 'not found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, state, close: () => new Promise((r) => server.close(r)) };
}
