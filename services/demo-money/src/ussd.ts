/**
 * Demo Money's USSD menu at *123# (build plan slice 8.3), answered over the CON/END HTTP callback Chainwright's USSD
 * runner speaks (ADR 0044). Every request carries the replies so far in `text`, joined by "*", so the menu keeps no
 * state between requests: it reads the whole path each time.
 *
 *   1. My balance      PIN → balance
 *   2. Withdraw cash   agent number → amount → PIN → done, with a reference
 *   3. Mini statement  PIN → the last three transactions
 *
 * Cash-outs go through the same code as the API, so the `double-fee` fault applies here too.
 */
import type { DemoStore } from './store.js';

export type CashOutFailure = 'bad_amount' | 'unknown_wallet' | 'unknown_agent' | 'wrong_pin' | 'insufficient_funds';

export type CashOutResult =
  | { ok: true; ref: string; amount: number; fee: number }
  | { ok: false; code: CashOutFailure; needed?: number };

export interface UssdDeps {
  store: DemoStore;
  cashOut(msisdn: string, agent: string, amount: number, pin: string): Promise<CashOutResult>;
  /** True when the PIN is the wallet's, compared in constant time. */
  checkPin(pin: string, expected: string): boolean;
  /** The fee the customer is told for an amount. */
  feeFor(amount: number): number;
}

const kes = (n: number): string => `KES ${n.toLocaleString('en-US')}`;
const con = (screen: string): string => `CON ${screen}`;
const end = (screen: string): string => `END ${screen}`;

export const MAIN_MENU = 'Demo Money\n1. My balance\n2. Withdraw cash\n3. Mini statement';

/** The answer to one USSD request: the phone number and every reply so far ("" when dialling). */
export async function ussdAnswer(request: { msisdn: string; text: string }, deps: UssdDeps): Promise<string> {
  const wallet = await deps.store.wallet(request.msisdn);
  if (!wallet) return end('This number has no Demo Money wallet.');
  const replies = request.text === '' ? [] : request.text.split('*').map((r) => r.trim());
  const [choice, ...rest] = replies;
  if (choice === undefined) return con(MAIN_MENU);

  if (choice === '1' || choice === '3') {
    const [pin] = rest;
    if (pin === undefined) return con('Enter PIN');
    if (!deps.checkPin(pin, wallet.pin)) return end('Wrong PIN. Try again later.');
    if (choice === '1') return end(`Your balance is ${kes(wallet.balance)}`);
    const latest = await deps.store.walletTransactions(wallet.msisdn, 3);
    if (latest.length === 0) return end('No transactions yet.');
    const lines = latest.map((t) => `${t.ref} ${kes(t.amount)} agent ${t.agent}${t.state === 'REVERSED' ? ' (reversed)' : ''}`);
    return end(`Last transactions:\n${lines.join('\n')}`);
  }

  if (choice === '2') {
    const [agentCode, amountText, pin] = rest;
    if (agentCode === undefined) return con('Enter agent number');
    const agent = await deps.store.agent(agentCode);
    if (!agent) return end(`Agent ${agentCode} was not found.`);
    if (amountText === undefined) return con('Enter amount');
    const amount = Number(amountText);
    if (!/^\d+$/.test(amountText) || amount < 50 || amount > 70000) return end('Enter an amount from KES 50 to KES 70,000.');
    if (pin === undefined) {
      return con(`Withdraw ${kes(amount)} at ${agent.name} (${agent.code})?\nFee ${kes(deps.feeFor(amount))}\nEnter PIN to confirm`);
    }
    const result = await deps.cashOut(wallet.msisdn, agent.code, amount, pin);
    if (result.ok) {
      return end(`Transaction successful. Ref: ${result.ref}\n${kes(result.amount)} paid out by agent ${agent.code}. Fee ${kes(result.fee)}.`);
    }
    if (result.code === 'wrong_pin') return end('Wrong PIN. Try again later.');
    if (result.code === 'insufficient_funds') return end(`Not enough money. You need ${kes(result.needed ?? amount)}.`);
    return end('The withdrawal could not be made. Try again later.');
  }

  return end('Invalid choice.');
}
