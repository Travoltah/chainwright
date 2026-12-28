/**
 * Demo Money's HTTP service (build plan slices 7.1a and 13.2): cash-out, transfer and airtime APIs, admin switches
 * for the demo, and an agent portal. It is a system for Chainwright to test, not part of Chainwright.
 *
 * - `/api/*` needs `Authorization: Bearer <api token>`.
 * - `/portal/*` is a small web site: an agent logs in with their agent number and the portal password.
 * - `/ussd` is the USSD menu (`*123#`), answered over the CON/END HTTP callback (build plan slice 8.3).
 * - The `double-fee` fault makes cash-outs take the fee twice while still reporting the normal fee, so the demo
 *   flow's balance check fails.
 * - After each payment the customer gets a receipt by SMS, when `sms` is set (build plan 9.5), and the recipient of
 *   a transfer is told; receipts show the real new balance, so the fault shows there too.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DemoStore, NewTransaction, Transaction } from './store.js';
import { airtimeReceipt, cashOutReceipt, transferReceipt, transferReceived, type SmsSender } from './sms.js';
import { LIMITS, PHONE, ussdAnswer, type PaymentFailure, type PaymentResult } from './ussd.js';

export const FAULTS = ['none', 'double-fee'] as const;
export type Fault = (typeof FAULTS)[number];

export interface DemoOptions {
  store: DemoStore;
  apiToken: string;
  agentPassword: string;
  fault?: Fault;
  /** Sends the customer's receipt SMS after each cash-out; without it, no SMS is sent. */
  sms?: SmsSender;
  /** Where problems sending SMS are reported (default: console.error). */
  log?: (message: string) => void;
}

/** The cash-out fee table: 10 up to 1,000, then 25. */
export function feeFor(amount: number): number {
  return amount <= 1000 ? 10 : 25;
}

/** The fee for sending money: 5 up to 1,000, then 15. Airtime has no fee. */
export function transferFeeFor(amount: number): number {
  return amount <= 1000 ? 5 : 15;
}

const inLimits = (amount: number, limits: { min: number; max: number }): boolean =>
  Number.isInteger(amount) && amount >= limits.min && amount <= limits.max;

/** The HTTP status for each reason a payment is refused. */
const FAILURE_STATUS: Record<PaymentFailure, number> = {
  bad_amount: 400,
  unknown_wallet: 404,
  unknown_agent: 404,
  unknown_recipient: 404,
  same_wallet: 400,
  bad_phone: 400,
  wrong_pin: 403,
  insufficient_funds: 409,
};

const MAX_BODY = 64 * 1024;
const SESSION_COOKIE = 'dm_session';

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

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'too_large', 'The request body is larger than 64 KB.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // reported below
  }
  throw new HttpError(400, 'bad_json', 'Send a JSON object.');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)} · Demo Money</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#f5f7f6;color:#1d2b25}
header{background:#14532d;color:#fff;padding:12px 24px;font-weight:600}
main{max-width:720px;margin:24px auto;padding:0 16px}
label{display:block;margin:12px 0 4px}
input{padding:8px;width:260px;max-width:100%}
button{margin-top:16px;padding:8px 16px;background:#166534;color:#fff;border:0;border-radius:4px}
table{border-collapse:collapse;width:100%;background:#fff}
th,td{border-bottom:1px solid #d8e0dc;padding:8px;text-align:left}
.error{color:#b91c1c}
</style></head><body><header>Demo Money · Agent portal</header><main>${body}</main></body></html>`;
}

function sendHtml(res: ServerResponse, status: number, html: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(html);
}

function redirect(res: ServerResponse, to: string, headers: Record<string, string> = {}): void {
  res.writeHead(303, { location: to, ...headers });
  res.end();
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

const statusText = (t: Transaction): string => (t.state === 'COMPLETED' ? 'Completed' : 'Reversed');
const money = (n: number): string => n.toLocaleString('en-US');

function newRef(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return `TX${[...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

function requireText(body: Record<string, unknown>, field: string): string {
  const v = body[field];
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'missing_field', `Give ${field}.`);
  return v.trim();
}

/** The API's answer when a payment is refused, in plain words. */
function refused(
  result: Extract<PaymentResult, { ok: false }>,
  c: { msisdn: string; limits: { min: number; max: number }; agent?: string; to?: string; phone?: string },
): HttpError {
  const message: Record<PaymentFailure, string> = {
    bad_amount: `amount is a whole number from ${money(c.limits.min)} to ${money(c.limits.max)}.`,
    unknown_wallet: `No wallet for ${c.msisdn}.`,
    unknown_agent: `No agent ${c.agent ?? ''}.`,
    unknown_recipient: `${c.to ?? ''} has no Demo Money wallet.`,
    same_wallet: 'to is the sending wallet; send money to another number.',
    bad_phone: `phone is a number in the form 2547XXXXXXXX (got ${c.phone ?? ''}).`,
    wrong_pin: 'The PIN is wrong.',
    insufficient_funds: `The wallet does not hold ${money(result.needed ?? 0)}.`,
  };
  return new HttpError(FAILURE_STATUS[result.code], result.code, message[result.code]);
}

export class DemoMoney {
  private fault: Fault;
  private readonly sessions = new Map<string, string>();

  constructor(private readonly options: DemoOptions) {
    this.fault = options.fault ?? 'none';
  }

  /** Creates the HTTP server; call `listen` on it. */
  server(): Server {
    return createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        if (e instanceof HttpError) return sendJson(res, e.status, { error: { code: e.code, message: e.message } });
        console.error(e);
        sendJson(res, 500, { error: { code: 'internal', message: 'Demo Money hit an unexpected error; see its log.' } });
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://demo-money');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    if (path === '/health') return sendJson(res, 200, { status: 'ok', service: 'demo-money', fault: this.fault });
    if (path === '/' || path === '/portal') return redirect(res, '/portal/login');
    if (path.startsWith('/portal/')) return this.portal(req, res, path, method);
    if (path === '/ussd') {
      if (method !== 'POST') throw new HttpError(405, 'method', 'The USSD callback takes POST.');
      const form = new URLSearchParams(await readBody(req));
      const answer = await ussdAnswer(
        { msisdn: form.get('phoneNumber') ?? '', text: form.get('text') ?? '' },
        {
          store: this.options.store,
          cashOut: (m, a, amount, pin) => this.cashOut(m, a, amount, pin),
          transfer: (m, to, amount, pin) => this.transfer(m, to, amount, pin),
          airtime: (m, phone, amount, pin) => this.airtime(m, phone, amount, pin),
          checkPin: sameSecret,
          feeFor,
          transferFeeFor,
        },
      );
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(answer);
      return;
    }
    if (path.startsWith('/api/')) {
      this.checkToken(req);
      return this.api(req, res, path, method);
    }
    throw new HttpError(404, 'not_found', `Nothing at ${path}.`);
  }

  private checkToken(req: IncomingMessage): void {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !sameSecret(token, this.options.apiToken)) {
      throw new HttpError(401, 'unauthorized', 'Send Authorization: Bearer <the Demo Money API token>.');
    }
  }

  private async api(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
    const { store } = this.options;
    if (path === '/api/cash-outs' && method === 'POST') {
      const body = await readJson(req);
      const msisdn = requireText(body, 'msisdn');
      const agentCode = requireText(body, 'agent');
      const pin = requireText(body, 'pin');
      const result = await this.cashOut(msisdn, agentCode, Number(body.amount), pin);
      if (!result.ok) throw refused(result, { msisdn, limits: LIMITS.CASH_OUT, agent: agentCode });
      const { ref, amount, fee } = result;
      return sendJson(res, 201, { ref, state: 'COMPLETED', amount, fee, message: `Ref ${ref}: ${money(amount)} paid out by agent ${agentCode}.` });
    }
    if (path === '/api/transfers' && method === 'POST') {
      const body = await readJson(req);
      const msisdn = requireText(body, 'msisdn');
      const to = requireText(body, 'to');
      const result = await this.transfer(msisdn, to, Number(body.amount), requireText(body, 'pin'));
      if (!result.ok) throw refused(result, { msisdn, limits: LIMITS.TRANSFER, to });
      const { ref, amount, fee } = result;
      return sendJson(res, 201, { ref, state: 'COMPLETED', amount, fee, to, message: `Ref ${ref}: ${money(amount)} sent to ${to}.` });
    }
    if (path === '/api/airtime' && method === 'POST') {
      const body = await readJson(req);
      const msisdn = requireText(body, 'msisdn');
      const phone = body.phone === undefined ? msisdn : requireText(body, 'phone');
      const result = await this.airtime(msisdn, phone, Number(body.amount), requireText(body, 'pin'));
      if (!result.ok) throw refused(result, { msisdn, limits: LIMITS.AIRTIME, phone });
      const { ref, amount, fee } = result;
      return sendJson(res, 201, { ref, state: 'COMPLETED', amount, fee, phone, message: `Ref ${ref}: ${money(amount)} airtime for ${phone}.` });
    }
    const txn = /^\/api\/transactions\/([A-Za-z0-9]+)$/.exec(path);
    if (txn && method === 'GET') {
      const t = await store.transaction(txn[1] as string);
      if (!t) throw new HttpError(404, 'unknown_transaction', `No transaction ${txn[1]}.`);
      const { debit: _debit, ...shown } = t;
      return sendJson(res, 200, shown);
    }
    if (path === '/api/admin/reversals' && method === 'POST') {
      const ref = requireText(await readJson(req), 'ref');
      const r = await store.reverse(ref);
      if (r === undefined) throw new HttpError(404, 'unknown_transaction', `No transaction ${ref}.`);
      if (r === 'already') throw new HttpError(409, 'already_reversed', `Transaction ${ref} was reversed already.`);
      return sendJson(res, 200, { ref, state: r.state, refunded: r.debit });
    }
    if (path === '/api/admin/fault') {
      if (method === 'PUT') {
        const fault = requireText(await readJson(req), 'fault');
        if (!(FAULTS as readonly string[]).includes(fault)) throw new HttpError(400, 'bad_fault', `fault is one of: ${FAULTS.join(', ')}.`);
        this.fault = fault as Fault;
      } else if (method !== 'GET') {
        throw new HttpError(405, 'method', 'Use GET or PUT.');
      }
      return sendJson(res, 200, { fault: this.fault });
    }
    if (path === '/api/admin/reset' && method === 'POST') {
      await store.reset();
      return sendJson(res, 200, { reset: true });
    }
    throw new HttpError(404, 'not_found', `Nothing at ${method} ${path}.`);
  }

  /** A cash-out, shared by the API and the USSD menu. The `double-fee` fault applies to both. */
  private async cashOut(msisdn: string, agentCode: string, amount: number, pin: string): Promise<PaymentResult> {
    const { store } = this.options;
    if (!inLimits(amount, LIMITS.CASH_OUT)) return { ok: false, code: 'bad_amount' };
    const wallet = await store.wallet(msisdn);
    if (!wallet) return { ok: false, code: 'unknown_wallet' };
    const agent = await store.agent(agentCode);
    if (!agent) return { ok: false, code: 'unknown_agent' };
    if (!sameSecret(pin, wallet.pin)) return { ok: false, code: 'wrong_pin' };
    const fee = feeFor(amount);
    // The demo's bug: the fee is taken twice, but the customer is told the normal fee.
    const debit = amount + (this.fault === 'double-fee' ? fee * 2 : fee);
    return this.settle({ kind: 'CASH_OUT', msisdn, agent: agentCode, counterparty: null, amount, fee, debit }, async (ref, sms) => {
      const now = await store.wallet(msisdn);
      await sms(msisdn, cashOutReceipt({ ref, amount, fee, agent: agentCode, agentName: agent.name, balance: now?.balance ?? 0 }));
    });
  }

  /** Sends money from one wallet to another, shared by the API and the USSD menu. */
  private async transfer(msisdn: string, to: string, amount: number, pin: string): Promise<PaymentResult> {
    const { store } = this.options;
    if (!inLimits(amount, LIMITS.TRANSFER)) return { ok: false, code: 'bad_amount' };
    const wallet = await store.wallet(msisdn);
    if (!wallet) return { ok: false, code: 'unknown_wallet' };
    const recipient = PHONE.test(to) ? await store.wallet(to) : undefined;
    if (!recipient) return { ok: false, code: 'unknown_recipient' };
    if (recipient.msisdn === wallet.msisdn) return { ok: false, code: 'same_wallet' };
    if (!sameSecret(pin, wallet.pin)) return { ok: false, code: 'wrong_pin' };
    const fee = transferFeeFor(amount);
    return this.settle({ kind: 'TRANSFER', msisdn, agent: null, counterparty: to, amount, fee, debit: amount + fee }, async (ref, sms) => {
      const [from, got] = await Promise.all([store.wallet(msisdn), store.wallet(to)]);
      await sms(msisdn, transferReceipt({ ref, amount, fee, to, toName: recipient.name, balance: from?.balance ?? 0 }));
      await sms(to, transferReceived({ ref, amount, from: msisdn, fromName: wallet.name, balance: got?.balance ?? 0 }));
    });
  }

  /** Buys airtime for a phone number (the customer's own or another), shared by the API and the USSD menu. */
  private async airtime(msisdn: string, phone: string, amount: number, pin: string): Promise<PaymentResult> {
    const { store } = this.options;
    if (!inLimits(amount, LIMITS.AIRTIME)) return { ok: false, code: 'bad_amount' };
    const wallet = await store.wallet(msisdn);
    if (!wallet) return { ok: false, code: 'unknown_wallet' };
    if (!PHONE.test(phone)) return { ok: false, code: 'bad_phone' };
    if (!sameSecret(pin, wallet.pin)) return { ok: false, code: 'wrong_pin' };
    return this.settle({ kind: 'AIRTIME', msisdn, agent: null, counterparty: phone, amount, fee: 0, debit: amount }, async (ref, sms) => {
      const now = await store.wallet(msisdn);
      await sms(msisdn, airtimeReceipt({ ref, amount, phone, balance: now?.balance ?? 0 }));
    });
  }

  /** Records a payment and starts its receipts; `insufficient_funds` when the wallet cannot cover what it is told. */
  private async settle(
    t: Omit<NewTransaction, 'ref'>,
    receipts: (ref: string, sms: (to: string, text: string) => Promise<void>) => Promise<void>,
  ): Promise<PaymentResult> {
    const ref = newRef();
    if ((await this.options.store.pay({ ref, ...t })) === 'insufficient') {
      return { ok: false, code: 'insufficient_funds', needed: t.amount + t.fee };
    }
    this.sendReceipts(ref, receipts);
    return { ok: true, ref, amount: t.amount, fee: t.fee };
  }

  /** Pending receipt SMS, so tests can wait for them. */
  private readonly sending = new Set<Promise<void>>();

  /** Sends receipts in the background, as a real system would; a failure is logged, never shown to the customer. */
  private sendReceipts(ref: string, receipts: (ref: string, sms: (to: string, text: string) => Promise<void>) => Promise<void>): void {
    const { sms } = this.options;
    if (!sms) return;
    const log = this.options.log ?? ((m: string) => console.error(m));
    const job = receipts(ref, (to, text) => sms({ to, text }))
      .catch((e: unknown) => log(`Could not send the receipt SMS for ${ref}: ${(e as Error).message}`))
      .finally(() => this.sending.delete(job));
    this.sending.add(job);
  }

  /** Resolves when every receipt SMS started so far has been sent (or failed). */
  async smsSent(): Promise<void> {
    await Promise.all([...this.sending]);
  }

  private async portal(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
    if (path === '/portal/login' && method === 'GET') return sendHtml(res, 200, this.loginPage());
    if (path === '/portal/login' && method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const code = (form.get('agent') ?? '').trim();
      const password = form.get('password') ?? '';
      const agent = code ? await this.options.store.agent(code) : undefined;
      if (!agent || !sameSecret(password, this.options.agentPassword)) {
        return sendHtml(res, 401, this.loginPage('The agent number or password is wrong.'));
      }
      const id = randomBytes(24).toString('base64url');
      this.sessions.set(id, agent.code);
      return redirect(res, '/portal/home', { 'set-cookie': `${SESSION_COOKIE}=${id}; Path=/portal; HttpOnly; SameSite=Lax` });
    }
    const agentCode = this.sessions.get(cookie(req, SESSION_COOKIE) ?? '');
    if (!agentCode) return redirect(res, '/portal/login');
    const agent = await this.options.store.agent(agentCode);
    if (path === '/portal/home') {
      return sendHtml(
        res,
        200,
        page('Home', `<h1>Welcome, ${escapeHtml(agent?.name ?? agentCode)}</h1><p>Agent ${escapeHtml(agentCode)}</p>` +
          `<nav><a href="/portal/transactions">Transaction history</a> · <a href="/portal/logout">Log out</a></nav>`),
      );
    }
    if (path === '/portal/transactions') {
      const rows = (await this.options.store.transactionsFor(agentCode))
        .map(
          (t) =>
            `<tr><td>${escapeHtml(t.ref)}</td><td>${escapeHtml(t.msisdn)}</td><td>${money(t.amount)}</td><td>${money(t.fee)}</td><td>${statusText(t)}</td></tr>`,
        )
        .join('');
      return sendHtml(
        res,
        200,
        page(
          'Transaction history',
          `<h1>Transaction history</h1><p><a href="/portal/home">Home</a></p>` +
            (rows
              ? `<table><thead><tr><th>Reference</th><th>Customer</th><th>Amount</th><th>Fee</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
              : '<p>No transactions yet.</p>'),
        ),
      );
    }
    if (path === '/portal/logout') {
      this.sessions.delete(cookie(req, SESSION_COOKIE) ?? '');
      return redirect(res, '/portal/login', { 'set-cookie': `${SESSION_COOKIE}=; Path=/portal; Max-Age=0` });
    }
    return sendHtml(res, 404, page('Not found', '<h1>Page not found</h1><p><a href="/portal/home">Home</a></p>'));
  }

  private loginPage(error?: string): string {
    return page(
      'Sign in',
      `<h1>Agent sign in</h1>${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}` +
        `<form method="post" action="/portal/login"><label for="agent">Agent number</label><input id="agent" name="agent" autocomplete="username">` +
        `<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password">` +
        `<div><button type="submit">Log in</button></div></form>`,
    );
  }
}
