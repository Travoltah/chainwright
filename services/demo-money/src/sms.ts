/**
 * How Demo Money sends SMS (build plan 9.5): over SMPP to an SMS centre, in the demo Telco Sim (ADR 0045). Each
 * message opens a connection, binds as a transmitter, sends and unbinds, which is plenty for a demo.
 */
import { SmppClient } from '@chainwright/telco-sim';

export interface SmsMessage {
  to: string;
  text: string;
}

/** Sends one SMS. Rejects when the SMS centre cannot be reached or refuses it. */
export type SmsSender = (message: SmsMessage) => Promise<void>;

export interface SmppSenderOptions {
  host: string;
  port: number;
  systemId: string;
  password: string;
  /** The sender id the customer sees. */
  from: string;
}

export function smppSender(options: SmppSenderOptions): SmsSender {
  return async ({ to, text }) => {
    const client = await SmppClient.connect({ host: options.host, port: options.port, systemId: options.systemId, password: options.password, mode: 'transmitter', timeoutMs: 5_000 });
    try {
      await client.send({ from: options.from, to, text });
    } finally {
      await client.unbind().catch(() => client.close());
    }
  };
}

const kes = (n: number): string => n.toLocaleString('en-US');

/** The receipt the sender gets after sending money. */
export function transferReceipt(r: { ref: string; amount: number; fee: number; to: string; toName: string; balance: number }): string {
  return `Confirmed. ${r.ref}: KES ${kes(r.amount)} sent to ${r.toName} (${r.to}). Fee KES ${kes(r.fee)}. New balance KES ${kes(r.balance)}.`;
}

/** The message the recipient gets when money arrives. */
export function transferReceived(r: { ref: string; amount: number; from: string; fromName: string; balance: number }): string {
  return `Confirmed. ${r.ref}: You have received KES ${kes(r.amount)} from ${r.fromName} (${r.from}). New balance KES ${kes(r.balance)}.`;
}

/** The receipt a customer gets after buying airtime. */
export function airtimeReceipt(r: { ref: string; amount: number; phone: string; balance: number }): string {
  return `Confirmed. ${r.ref}: KES ${kes(r.amount)} airtime bought for ${r.phone}. New balance KES ${kes(r.balance)}.`;
}

/** The receipt a customer gets after a cash-out. */
export function cashOutReceipt(r: { ref: string; amount: number; fee: number; agent: string; agentName: string; balance: number }): string {
  return `Confirmed. ${r.ref}: KES ${kes(r.amount)} withdrawn at agent ${r.agent} (${r.agentName}). Fee KES ${kes(r.fee)}. New balance KES ${kes(r.balance)}.`;
}
