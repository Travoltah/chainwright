/**
 * A small SMPP 3.4 client on the same codec: it binds, sends text (split into parts when it is long), answers
 * `deliver_sm`, and collects delivery receipts. Telco Sim's tests use it, and so can a system under test written in
 * Node (build plan 9.5: Demo Money).
 */
import { connect, type Socket } from 'node:net';
import { decodePdu, encodePdu, PduReader, smBody, STATUS, statusName, type BindCommand, type Pdu, type SmBody } from './pdu.js';
import { encodeText } from './text.js';

export interface SmppClientOptions {
  host: string;
  port: number;
  systemId: string;
  password: string;
  /** How to bind (default transceiver, which also receives receipts). */
  mode?: 'transmitter' | 'receiver' | 'transceiver';
  /** How long to wait for each answer (default 10s). */
  timeoutMs?: number;
}

export interface SendOptions {
  from: string;
  to: string;
  text: string;
  /** Ask for a delivery receipt (registered_delivery 1). */
  receipt?: boolean;
}

/** An SMPP answer with an error status, or no answer in time. */
export class SmppError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

type Waiter = { resolve: (pdu: Pdu) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class SmppClient {
  private sequence = 0;
  private ref = Math.floor(Math.random() * 256);
  private readonly waiters = new Map<number, Waiter>();
  private readonly delivered: SmBody[] = [];
  private deliverWaiters: ((b: SmBody) => void)[] = [];
  private readonly reader = new PduReader();
  private readonly timeoutMs: number;

  private constructor(
    private readonly socket: Socket,
    timeoutMs: number,
  ) {
    this.timeoutMs = timeoutMs;
    socket.on('data', (chunk: Buffer) => {
      for (const frame of this.reader.push(chunk)) this.receive(decodePdu(frame));
    });
    socket.on('close', () => {
      for (const [seq, w] of this.waiters) {
        clearTimeout(w.timer);
        w.reject(new SmppError('The SMPP connection closed before an answer came.'));
        this.waiters.delete(seq);
      }
    });
    socket.on('error', () => socket.destroy());
  }

  /** Connects and binds. Throws `SmppError` when the bind is refused, naming the reason. */
  static async connect(options: SmppClientOptions): Promise<SmppClient> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect(options.port, options.host, () => {
        s.off('error', reject);
        resolve(s);
      });
      s.once('error', reject);
    });
    const client = new SmppClient(socket, options.timeoutMs ?? 10_000);
    const command: BindCommand = `bind_${options.mode ?? 'transceiver'}`;
    const resp = await client.request({
      command,
      status: 0,
      sequence: 0,
      body: { systemId: options.systemId, password: options.password, systemType: '', interfaceVersion: 0x34, addrTon: 0, addrNpi: 0, addressRange: '' },
    });
    if (resp.status !== STATUS.ESME_ROK) {
      client.close();
      throw new SmppError(`Telco Sim refused the bind (${statusName(resp.status)}). Check the system id and password.`, resp.status);
    }
    return client;
  }

  /** Sends a PDU with the next sequence number and resolves with the answer to it. */
  request(pdu: Pdu): Promise<Pdu> {
    this.sequence = (this.sequence % 0x7fffffff) + 1;
    const sequence = this.sequence;
    return new Promise<Pdu>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(sequence);
        reject(new SmppError(`No answer to ${pdu.command} within ${this.timeoutMs} ms.`));
      }, this.timeoutMs);
      this.waiters.set(sequence, { resolve, reject, timer });
      this.socket.write(encodePdu({ ...pdu, sequence } as Pdu));
    });
  }

  /** Sends one SMS, in parts when it is long. Resolves with the message id of each part. */
  async send(m: SendOptions): Promise<string[]> {
    this.ref = (this.ref + 1) % 256;
    const { dataCoding, parts } = encodeText(m.text, this.ref);
    const ids: string[] = [];
    for (const shortMessage of parts) {
      const resp = await this.request({
        command: 'submit_sm',
        status: 0,
        sequence: 0,
        body: smBody({
          sourceTon: /^\+?\d+$/.test(m.from) ? 1 : 5,
          sourceNpi: /^\+?\d+$/.test(m.from) ? 1 : 0,
          source: m.from,
          destination: m.to,
          esmClass: parts.length > 1 ? 0x40 : 0,
          registeredDelivery: m.receipt ? 1 : 0,
          dataCoding,
          shortMessage,
        }),
      });
      if (resp.status !== STATUS.ESME_ROK || resp.command !== 'submit_sm_resp') {
        throw new SmppError(`Telco Sim refused the message (${statusName(resp.status)}).`, resp.status);
      }
      ids.push(resp.body.messageId);
    }
    return ids;
  }

  async enquireLink(): Promise<void> {
    await this.request({ command: 'enquire_link', status: 0, sequence: 0 });
  }

  /** The next `deliver_sm` (such as a delivery receipt) that arrives, or one that already did. */
  nextDelivery(timeoutMs = this.timeoutMs): Promise<SmBody> {
    const ready = this.delivered.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise<SmBody>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.deliverWaiters = this.deliverWaiters.filter((w) => w !== take);
        reject(new SmppError(`No deliver_sm arrived within ${timeoutMs} ms.`));
      }, timeoutMs);
      const take = (b: SmBody): void => {
        clearTimeout(timer);
        resolve(b);
      };
      this.deliverWaiters.push(take);
    });
  }

  /** Unbinds and closes the connection. */
  async unbind(): Promise<void> {
    try {
      await this.request({ command: 'unbind', status: 0, sequence: 0 });
    } finally {
      this.close();
    }
  }

  close(): void {
    this.socket.end();
  }

  private receive(pdu: Pdu): void {
    if (pdu.command === 'deliver_sm') {
      this.socket.write(encodePdu({ command: 'deliver_sm_resp', status: STATUS.ESME_ROK, sequence: pdu.sequence, body: { messageId: '' } }));
      const waiter = this.deliverWaiters.shift();
      if (waiter) waiter(pdu.body);
      else this.delivered.push(pdu.body);
      return;
    }
    if (pdu.command === 'enquire_link') {
      this.socket.write(encodePdu({ command: 'enquire_link_resp', status: STATUS.ESME_ROK, sequence: pdu.sequence }));
      return;
    }
    const waiter = this.waiters.get(pdu.sequence);
    if (!waiter) return;
    this.waiters.delete(pdu.sequence);
    clearTimeout(waiter.timer);
    waiter.resolve(pdu);
  }
}
