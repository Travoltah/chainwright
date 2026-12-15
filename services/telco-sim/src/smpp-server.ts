/**
 * Telco Sim's SMPP 3.4 server (ADR 0045). A system under test binds as a transmitter, transceiver or receiver with
 * the configured system id and password, and sends SMS with `submit_sm`. Each message goes into the inbox. When a
 * `submit_sm` asks for a delivery receipt, a `deliver_sm` receipt (`stat:DELIVRD`) goes back on the same bind if it
 * is a transceiver, otherwise to a receiver bound with the same system id.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { newMessageId, PartJoiner, type Inbox } from './inbox.js';
import {
  decodePdu,
  encodePdu,
  findTlv,
  PduError,
  PduReader,
  smBody,
  STATUS,
  TLV,
  type BindCommand,
  type Pdu,
  type SmBody,
} from './pdu.js';
import { decodeText, encodeGsm, readUdh, type PartInfo } from './text.js';

export interface SmppServerOptions {
  inbox: Inbox;
  systemId: string;
  password: string;
  /** The system id Telco Sim names itself in bind responses. */
  serverId?: string;
  clock?: () => number;
}

type BindKind = 'transmitter' | 'receiver' | 'transceiver';

const BIND_KINDS: Record<BindCommand, BindKind> = {
  bind_transmitter: 'transmitter',
  bind_receiver: 'receiver',
  bind_transceiver: 'transceiver',
};

const ESM_UDHI = 0x40;
const ESM_RECEIPT = 0x04;
const MESSAGE_STATE_DELIVERED = 2;

function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** YYMMDDhhmm in UTC, the date format of delivery receipts. */
function receiptDate(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getUTCFullYear() % 100)}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}`;
}

/** The text of a `submit_sm`, and its part details when it is one part of a long message. */
export function messageText(body: SmBody): { text: string; part?: PartInfo } {
  const payload = findTlv(body.tlvs, TLV.message_payload);
  let octets = body.shortMessage.length === 0 && payload ? payload : body.shortMessage;
  let part: PartInfo | undefined;
  if (body.esmClass & ESM_UDHI) {
    const udh = readUdh(octets);
    octets = udh.rest;
    part = udh.part;
  }
  const ref = findTlv(body.tlvs, TLV.sar_msg_ref_num);
  const total = findTlv(body.tlvs, TLV.sar_total_segments);
  const seq = findTlv(body.tlvs, TLV.sar_segment_seqnum);
  if (!part && ref?.length === 2 && total?.length === 1 && seq?.length === 1) {
    part = { ref: ref.readUInt16BE(0), total: total.readUInt8(0), seq: seq.readUInt8(0) };
  }
  return { text: decodeText(octets, body.dataCoding), ...(part ? { part } : {}) };
}

export class Session {
  bound: BindKind | undefined;
  systemId = '';
  private sequence = 0;
  private readonly reader = new PduReader();

  constructor(
    readonly socket: Socket,
    private readonly server: SmppServer,
  ) {
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('error', () => socket.destroy());
  }

  get canReceive(): boolean {
    return this.bound === 'receiver' || this.bound === 'transceiver';
  }

  send(pdu: Pdu): void {
    if (!this.socket.destroyed) this.socket.write(encodePdu(pdu));
  }

  nextSequence(): number {
    this.sequence = (this.sequence % 0x7fffffff) + 1;
    return this.sequence;
  }

  private receive(chunk: Buffer): void {
    let frames: Buffer[];
    try {
      frames = this.reader.push(chunk);
    } catch (e) {
      // The stream cannot be read after a bad length: answer, then close.
      const err = e as PduError;
      this.send({ command: 'generic_nack', status: err.status, sequence: err.sequence });
      this.socket.end();
      return;
    }
    for (const frame of frames) {
      let pdu: Pdu;
      try {
        pdu = decodePdu(frame);
      } catch (e) {
        if (!(e instanceof PduError)) throw e;
        this.send({ command: 'generic_nack', status: e.status, sequence: e.sequence });
        continue;
      }
      this.server.handle(this, pdu);
    }
  }
}

export class SmppServer {
  private readonly sessions = new Set<Session>();
  private readonly joiner: PartJoiner;
  private readonly clock: () => number;
  private readonly net: Server;

  constructor(private readonly options: SmppServerOptions) {
    this.clock = options.clock ?? Date.now;
    this.joiner = new PartJoiner(undefined, this.clock);
    this.net = createServer((socket) => {
      const session = new Session(socket, this);
      this.sessions.add(session);
      socket.on('close', () => this.sessions.delete(session));
    });
  }

  /** Starts listening; resolves with the port (useful with port 0). */
  listen(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.net.once('error', reject);
      this.net.listen(port, host, () => {
        this.net.off('error', reject);
        resolve((this.net.address() as AddressInfo).port);
      });
    });
  }

  close(): Promise<void> {
    for (const s of this.sessions) s.socket.destroy();
    return new Promise((resolve) => this.net.close(() => resolve()));
  }

  /** How many connections are bound now. */
  get boundCount(): number {
    let n = 0;
    for (const s of this.sessions) if (s.bound) n++;
    return n;
  }

  /** @internal Called by a session for each PDU it reads. */
  handle(session: Session, pdu: Pdu): void {
    const { sequence } = pdu;
    switch (pdu.command) {
      case 'bind_transmitter':
      case 'bind_receiver':
      case 'bind_transceiver': {
        const resp = `${pdu.command}_resp` as const;
        const answer = (status: number): void =>
          session.send({
            command: resp,
            status,
            sequence,
            body: { systemId: this.options.serverId ?? 'TelcoSim', tlvs: [{ tag: TLV.sc_interface_version, value: Buffer.from([0x34]) }] },
          });
        if (session.bound) return answer(STATUS.ESME_RALYBND);
        if (pdu.body.systemId !== this.options.systemId) return answer(STATUS.ESME_RINVSYSID);
        if (!sameSecret(pdu.body.password, this.options.password)) return answer(STATUS.ESME_RINVPASWD);
        session.bound = BIND_KINDS[pdu.command];
        session.systemId = pdu.body.systemId;
        return answer(STATUS.ESME_ROK);
      }
      case 'submit_sm':
        return this.submit(session, pdu.body, sequence);
      case 'enquire_link':
        return session.send({ command: 'enquire_link_resp', status: STATUS.ESME_ROK, sequence });
      case 'unbind':
        session.send({ command: 'unbind_resp', status: STATUS.ESME_ROK, sequence });
        session.bound = undefined;
        session.socket.end();
        return;
      case 'deliver_sm_resp':
      case 'enquire_link_resp':
      case 'generic_nack':
      case 'unbind_resp':
        // Answers to what Telco Sim sent; nothing to do.
        return;
      default:
        return session.send({ command: 'generic_nack', status: STATUS.ESME_RINVCMDID, sequence });
    }
  }

  private submit(session: Session, body: SmBody, sequence: number): void {
    const fail = (status: number): void => session.send({ command: 'submit_sm_resp', status, sequence, body: { messageId: '' } });
    if (session.bound !== 'transmitter' && session.bound !== 'transceiver') return fail(STATUS.ESME_RINVBNDSTS);
    if (!body.destination.trim()) return fail(STATUS.ESME_RINVDSTADR);
    const messageId = newMessageId();
    const submittedAt = this.clock();
    const { text, part } = messageText(body);
    session.send({ command: 'submit_sm_resp', status: STATUS.ESME_ROK, sequence, body: { messageId } });
    const whole = part ? this.joiner.add(body.source, body.destination, part, text) : text;
    if (whole !== undefined) this.options.inbox.add({ id: messageId, from: body.source, to: body.destination, text: whole, via: 'smpp' });
    if ((body.registeredDelivery & 0x03) === 0x01) this.receipt(session, body, messageId, submittedAt, text);
  }

  /** Sends a `deliver_sm` delivery receipt for one submitted part (SMPP 3.4 Appendix B format). */
  private receipt(from: Session, body: SmBody, messageId: string, submittedAt: number, text: string): void {
    const target = from.canReceive ? from : [...this.sessions].find((s) => s.canReceive && s.systemId === from.systemId);
    if (!target) return;
    const date = receiptDate(submittedAt);
    const done = receiptDate(this.clock());
    const receipt = `id:${messageId} sub:001 dlvrd:001 submit date:${date} done date:${done} stat:DELIVRD err:000 text:${text.slice(0, 20)}`;
    target.send({
      command: 'deliver_sm',
      status: STATUS.ESME_ROK,
      sequence: target.nextSequence(),
      body: smBody({
        sourceTon: body.destTon,
        sourceNpi: body.destNpi,
        source: body.destination,
        destTon: body.sourceTon,
        destNpi: body.sourceNpi,
        destination: body.source,
        esmClass: ESM_RECEIPT,
        shortMessage: encodeGsm(receipt),
        tlvs: [
          { tag: TLV.receipted_message_id, value: Buffer.from(`${messageId}\0`, 'latin1') },
          { tag: TLV.message_state, value: Buffer.from([MESSAGE_STATE_DELIVERED]) },
        ],
      }),
    });
  }
}
