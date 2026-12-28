/**
 * Demo Money's USSD menu at *123# (build plan slices 8.3 and 13.2), answered over the CON/END HTTP callback
 * Chainwright's USSD runner speaks (ADR 0044). Every request carries the replies so far in `text`, joined by "*", so
 * the menu keeps no state between requests: it reads the whole path each time.
 *
 *   1. My balance      PIN → balance
 *   2. Withdraw cash   agent number → amount → PIN → done, with a reference
 *   3. Mini statement  PIN → the last three transactions
 *   4. Send money      recipient's number → amount → PIN → done, with a reference
 *   5. Buy airtime     1 my number, or 2 another number → (that number) → amount → PIN → done, with a reference
 *
 * Payments go through the same code as the API, so the `double-fee` fault applies to cash-outs here too.
 */
import type { DemoStore, Transaction } from './store.js';

export type PaymentFailure =
  | 'bad_amount'
  | 'unknown_wallet'
  | 'unknown_agent'
  | 'unknown_recipient'
  | 'same_wallet'
  | 'bad_phone'
  | 'wrong_pin'
  | 'insufficient_funds';

export type PaymentResult =
  | { ok: true; ref: string; amount: number; fee: number }
  | { ok: false; code: PaymentFailure; needed?: number };

/** The limits on each kind of payment, in whole shillings. */
export const LIMITS = {
  CASH_OUT: { min: 50, max: 70_000 },
  TRANSFER: { min: 10, max: 70_000 },
  AIRTIME: { min: 10, max: 10_000 },
} as const;

export interface UssdDeps {
  store: DemoStore;
  cashOut(msisdn: string, agent: string, amount: number, pin: string): Promise<PaymentResult>;
  transfer(msisdn: string, to: string, amount: number, pin: string): Promise<PaymentResult>;
  airtime(msisdn: string, phone: string, amount: number, pin: string): Promise<PaymentResult>;
  /** True when the PIN is the wallet's, compared in constant time. */
  checkPin(pin: string, expected: string): boolean;
  /** The fee the customer is told for a cash-out. */
  feeFor(amount: number): number;
  /** The fee the customer is told for sending money. */
  transferFeeFor(amount: number): number;
}

const kes = (n: number): string => `KES ${n.toLocaleString('en-US')}`;
const con = (screen: string): string => `CON ${screen}`;
const end = (screen: string): string => `END ${screen}`;

/** A Kenyan mobile number in international form, as Demo Money stores them. */
export const PHONE = /^254\d{9}$/;

export const MAIN_MENU = 'Demo Money\n1. My balance\n2. Withdraw cash\n3. Mini statement\n4. Send money\n5. Buy airtime';

/** One line of the mini statement. */
function statementLine(t: Transaction): string {
  const what = t.kind === 'TRANSFER' ? `to ${t.counterparty}` : t.kind === 'AIRTIME' ? `airtime ${t.counterparty}` : `agent ${t.agent}`;
  return `${t.ref} ${kes(t.amount)} ${what}${t.state === 'REVERSED' ? ' (reversed)' : ''}`;
}

/** The amount reply, or the screen that ends the session when it is outside the limits. */
function amountFrom(text: string, limits: { min: number; max: number }): number | string {
  const amount = Number(text);
  if (!/^\d+$/.test(text) || amount < limits.min || amount > limits.max) return end(`Enter an amount from ${kes(limits.min)} to ${kes(limits.max)}.`);
  return amount;
}

function failure(result: Extract<PaymentResult, { ok: false }>, amount: number, what: string): string {
  if (result.code === 'wrong_pin') return end('Wrong PIN. Try again later.');
  if (result.code === 'insufficient_funds') return end(`Not enough money. You need ${kes(result.needed ?? amount)}.`);
  return end(`The ${what} could not be made. Try again later.`);
}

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
    return end(`Last transactions:\n${latest.map(statementLine).join('\n')}`);
  }

  if (choice === '2') {
    const [agentCode, amountText, pin] = rest;
    if (agentCode === undefined) return con('Enter agent number');
    const agent = await deps.store.agent(agentCode);
    if (!agent) return end(`Agent ${agentCode} was not found.`);
    if (amountText === undefined) return con('Enter amount');
    const amount = amountFrom(amountText, LIMITS.CASH_OUT);
    if (typeof amount === 'string') return amount;
    if (pin === undefined) {
      return con(`Withdraw ${kes(amount)} at ${agent.name} (${agent.code})?\nFee ${kes(deps.feeFor(amount))}\nEnter PIN to confirm`);
    }
    const result = await deps.cashOut(wallet.msisdn, agent.code, amount, pin);
    if (result.ok) {
      return end(`Transaction successful. Ref: ${result.ref}\n${kes(result.amount)} paid out by agent ${agent.code}. Fee ${kes(result.fee)}.`);
    }
    return failure(result, amount, 'withdrawal');
  }

  if (choice === '4') {
    const [to, amountText, pin] = rest;
    if (to === undefined) return con("Enter the recipient's phone number");
    const recipient = PHONE.test(to) ? await deps.store.wallet(to) : undefined;
    if (!recipient) return end(`${to} has no Demo Money wallet.`);
    if (recipient.msisdn === wallet.msisdn) return end('You cannot send money to your own number.');
    if (amountText === undefined) return con('Enter amount');
    const amount = amountFrom(amountText, LIMITS.TRANSFER);
    if (typeof amount === 'string') return amount;
    if (pin === undefined) {
      return con(`Send ${kes(amount)} to ${recipient.name} (${recipient.msisdn})?\nFee ${kes(deps.transferFeeFor(amount))}\nEnter PIN to confirm`);
    }
    const result = await deps.transfer(wallet.msisdn, recipient.msisdn, amount, pin);
    if (result.ok) {
      return end(`Transaction successful. Ref: ${result.ref}\n${kes(result.amount)} sent to ${recipient.name} (${recipient.msisdn}). Fee ${kes(result.fee)}.`);
    }
    return failure(result, amount, 'transfer');
  }

  if (choice === '5') {
    const [whose, ...after] = rest;
    if (whose === undefined) return con('Buy airtime for\n1. My number\n2. Another number');
    if (whose !== '1' && whose !== '2') return end('Invalid choice.');
    const [phone, amountText, pin] = whose === '1' ? [wallet.msisdn, ...after] : after;
    if (phone === undefined) return con('Enter the phone number');
    if (!PHONE.test(phone)) return end('Enter the number in the form 2547XXXXXXXX.');
    if (amountText === undefined) return con('Enter amount');
    const amount = amountFrom(amountText, LIMITS.AIRTIME);
    if (typeof amount === 'string') return amount;
    if (pin === undefined) return con(`Buy ${kes(amount)} airtime for ${phone}?\nEnter PIN to confirm`);
    const result = await deps.airtime(wallet.msisdn, phone, amount, pin);
    if (result.ok) return end(`Transaction successful. Ref: ${result.ref}\n${kes(result.amount)} airtime for ${phone}.`);
    return failure(result, amount, 'airtime purchase');
  }

  return end('Invalid choice.');
}
