/**
 * A small SMPP 3.4 codec: the PDUs Telco Sim needs, encoded and decoded by hand (ADR 0045). Every PDU is a 16-byte
 * header (command_length, command_id, command_status, sequence_number, all 32-bit big-endian) and a body of
 * C-strings, single octets and optional TLVs.
 */

/** Command ids from the SMPP 3.4 specification, section 5.1.2.1. */
export const COMMAND_IDS = {
  generic_nack: 0x80000000,
  bind_receiver: 0x00000001,
  bind_receiver_resp: 0x80000001,
  bind_transmitter: 0x00000002,
  bind_transmitter_resp: 0x80000002,
  submit_sm: 0x00000004,
  submit_sm_resp: 0x80000004,
  deliver_sm: 0x00000005,
  deliver_sm_resp: 0x80000005,
  unbind: 0x00000006,
  unbind_resp: 0x80000006,
  bind_transceiver: 0x00000009,
  bind_transceiver_resp: 0x80000009,
  enquire_link: 0x00000015,
  enquire_link_resp: 0x80000015,
} as const;

export type Command = keyof typeof COMMAND_IDS;

const COMMANDS_BY_ID = new Map<number, Command>(Object.entries(COMMAND_IDS).map(([name, id]) => [id, name as Command]));

/** The command_status values Telco Sim uses (section 5.1.3). */
export const STATUS = {
  ESME_ROK: 0x00000000,
  ESME_RINVMSGLEN: 0x00000001,
  ESME_RINVCMDLEN: 0x00000002,
  ESME_RINVCMDID: 0x00000003,
  ESME_RINVBNDSTS: 0x00000004,
  ESME_RALYBND: 0x00000005,
  ESME_RSYSERR: 0x00000008,
  ESME_RINVDSTADR: 0x0000000b,
  ESME_RBINDFAIL: 0x0000000d,
  ESME_RINVPASWD: 0x0000000e,
  ESME_RINVSYSID: 0x0000000f,
} as const;

/** The name of a command_status value, for messages (`ESME_RINVPASWD`), or its number in hex. */
export function statusName(status: number): string {
  for (const [name, value] of Object.entries(STATUS)) if (value === status) return name;
  return `0x${status.toString(16).padStart(8, '0')}`;
}

/** TLV tags Telco Sim reads or writes (section 5.3.2). */
export const TLV = {
  receipted_message_id: 0x001e,
  sar_msg_ref_num: 0x020c,
  sar_total_segments: 0x020e,
  sar_segment_seqnum: 0x020f,
  sc_interface_version: 0x0210,
  message_payload: 0x0424,
  message_state: 0x0427,
} as const;

export interface Tlv {
  tag: number;
  value: Buffer;
}

export interface BindBody {
  systemId: string;
  password: string;
  systemType: string;
  interfaceVersion: number;
  addrTon: number;
  addrNpi: number;
  addressRange: string;
}

export interface BindRespBody {
  systemId: string;
  tlvs: Tlv[];
}

/** The body of `submit_sm` and `deliver_sm`, which share one layout. */
export interface SmBody {
  serviceType: string;
  sourceTon: number;
  sourceNpi: number;
  source: string;
  destTon: number;
  destNpi: number;
  destination: string;
  esmClass: number;
  protocolId: number;
  priority: number;
  scheduleDeliveryTime: string;
  validityPeriod: string;
  registeredDelivery: number;
  replaceIfPresent: number;
  dataCoding: number;
  defaultMsgId: number;
  shortMessage: Buffer;
  tlvs: Tlv[];
}

interface Base<C extends Command> {
  command: C;
  status: number;
  sequence: number;
}

export type BindCommand = 'bind_transmitter' | 'bind_receiver' | 'bind_transceiver';
export type EmptyCommand = 'enquire_link' | 'enquire_link_resp' | 'unbind' | 'unbind_resp' | 'generic_nack';

export type Pdu =
  | (Base<BindCommand> & { body: BindBody })
  | (Base<'bind_transmitter_resp' | 'bind_receiver_resp' | 'bind_transceiver_resp'> & { body: BindRespBody })
  | (Base<'submit_sm' | 'deliver_sm'> & { body: SmBody })
  | (Base<'submit_sm_resp' | 'deliver_sm_resp'> & { body: { messageId: string } })
  | Base<EmptyCommand>;

/** A PDU that could not be read. `status` and `sequence` are what a `generic_nack` should carry. */
export class PduError extends Error {
  constructor(
    readonly status: number,
    readonly sequence: number,
    message: string,
  ) {
    super(message);
  }
}

/** The largest PDU Telco Sim reads. Longer ones are refused and the connection is closed. */
export const MAX_PDU_LENGTH = 64 * 1024;
const HEADER = 16;

/** Defaults for the fields of a `submit_sm` or `deliver_sm` that tests and the client rarely set. */
export function smBody(fields: Partial<SmBody> & Pick<SmBody, 'source' | 'destination' | 'shortMessage'>): SmBody {
  return {
    serviceType: '',
    sourceTon: 0,
    sourceNpi: 0,
    destTon: 1,
    destNpi: 1,
    esmClass: 0,
    protocolId: 0,
    priority: 0,
    scheduleDeliveryTime: '',
    validityPeriod: '',
    registeredDelivery: 0,
    replaceIfPresent: 0,
    dataCoding: 0,
    defaultMsgId: 0,
    tlvs: [],
    ...fields,
  };
}

// ---------- encoding ----------

class Writer {
  private readonly parts: Buffer[] = [];

  cstring(s: string): this {
    this.parts.push(Buffer.from(s, 'latin1'), Buffer.alloc(1));
    return this;
  }

  u8(n: number): this {
    this.parts.push(Buffer.from([n & 0xff]));
    return this;
  }

  bytes(b: Buffer): this {
    this.parts.push(b);
    return this;
  }

  tlvs(list: Tlv[]): this {
    for (const t of list) {
      const head = Buffer.alloc(4);
      head.writeUInt16BE(t.tag, 0);
      head.writeUInt16BE(t.value.length, 2);
      this.parts.push(head, t.value);
    }
    return this;
  }

  buffer(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function encodeBody(pdu: Pdu): Buffer {
  const w = new Writer();
  switch (pdu.command) {
    case 'bind_transmitter':
    case 'bind_receiver':
    case 'bind_transceiver': {
      const b = pdu.body;
      return w.cstring(b.systemId).cstring(b.password).cstring(b.systemType).u8(b.interfaceVersion).u8(b.addrTon).u8(b.addrNpi).cstring(b.addressRange).buffer();
    }
    case 'bind_transmitter_resp':
    case 'bind_receiver_resp':
    case 'bind_transceiver_resp':
      // The body is not returned with an error status (section 4.1.2).
      return pdu.status === STATUS.ESME_ROK ? w.cstring(pdu.body.systemId).tlvs(pdu.body.tlvs).buffer() : w.buffer();
    case 'submit_sm':
    case 'deliver_sm': {
      const b = pdu.body;
      if (b.shortMessage.length > 254) throw new RangeError('short_message is longer than 254 octets; use the message_payload TLV instead.');
      return w
        .cstring(b.serviceType)
        .u8(b.sourceTon)
        .u8(b.sourceNpi)
        .cstring(b.source)
        .u8(b.destTon)
        .u8(b.destNpi)
        .cstring(b.destination)
        .u8(b.esmClass)
        .u8(b.protocolId)
        .u8(b.priority)
        .cstring(b.scheduleDeliveryTime)
        .cstring(b.validityPeriod)
        .u8(b.registeredDelivery)
        .u8(b.replaceIfPresent)
        .u8(b.dataCoding)
        .u8(b.defaultMsgId)
        .u8(b.shortMessage.length)
        .bytes(b.shortMessage)
        .tlvs(b.tlvs)
        .buffer();
    }
    case 'submit_sm_resp':
      return pdu.status === STATUS.ESME_ROK ? w.cstring(pdu.body.messageId).buffer() : w.buffer();
    case 'deliver_sm_resp':
      return w.cstring(pdu.body.messageId).buffer();
    default:
      return w.buffer();
  }
}

/** Encodes a PDU, header included. */
export function encodePdu(pdu: Pdu): Buffer {
  const body = encodeBody(pdu);
  const head = Buffer.alloc(HEADER);
  head.writeUInt32BE(HEADER + body.length, 0);
  head.writeUInt32BE(COMMAND_IDS[pdu.command], 4);
  head.writeUInt32BE(pdu.status >>> 0, 8);
  head.writeUInt32BE(pdu.sequence >>> 0, 12);
  return Buffer.concat([head, body]);
}

// ---------- decoding ----------

class Reader {
  private pos = 0;

  constructor(
    private readonly buf: Buffer,
    private readonly sequence: number,
  ) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  private fail(what: string): never {
    throw new PduError(STATUS.ESME_RINVCMDLEN, this.sequence, `The PDU ends inside ${what}.`);
  }

  cstring(what: string, max: number): string {
    const end = this.buf.indexOf(0, this.pos);
    if (end < 0) this.fail(what);
    if (end - this.pos > max - 1) throw new PduError(STATUS.ESME_RINVMSGLEN, this.sequence, `${what} is longer than ${max - 1} characters.`);
    const s = this.buf.toString('latin1', this.pos, end);
    this.pos = end + 1;
    return s;
  }

  u8(what: string): number {
    if (this.pos + 1 > this.buf.length) this.fail(what);
    return this.buf.readUInt8(this.pos++);
  }

  bytes(n: number, what: string): Buffer {
    if (this.pos + n > this.buf.length) this.fail(what);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return Buffer.from(b);
  }

  tlvs(): Tlv[] {
    const list: Tlv[] = [];
    while (!this.done) {
      if (this.pos + 4 > this.buf.length) this.fail('a TLV header');
      const tag = this.buf.readUInt16BE(this.pos);
      const length = this.buf.readUInt16BE(this.pos + 2);
      this.pos += 4;
      list.push({ tag, value: this.bytes(length, `TLV 0x${tag.toString(16).padStart(4, '0')}`) });
    }
    return list;
  }
}

/**
 * Decodes one whole PDU (as `PduReader` hands them out). Throws `PduError` for an unknown command or a body that
 * does not fit its layout; the error carries the status and sequence number for the `generic_nack`.
 */
export function decodePdu(buf: Buffer): Pdu {
  if (buf.length < HEADER) throw new PduError(STATUS.ESME_RINVCMDLEN, 0, 'A PDU is at least 16 bytes long.');
  const length = buf.readUInt32BE(0);
  const commandId = buf.readUInt32BE(4);
  const status = buf.readUInt32BE(8);
  const sequence = buf.readUInt32BE(12);
  if (length !== buf.length) throw new PduError(STATUS.ESME_RINVCMDLEN, sequence, `command_length says ${length} bytes, but the PDU has ${buf.length}.`);
  const command = COMMANDS_BY_ID.get(commandId);
  if (!command) throw new PduError(STATUS.ESME_RINVCMDID, sequence, `Telco Sim does not handle command 0x${commandId.toString(16).padStart(8, '0')}.`);
  const r = new Reader(buf.subarray(HEADER), sequence);
  switch (command) {
    case 'bind_transmitter':
    case 'bind_receiver':
    case 'bind_transceiver':
      return {
        command,
        status,
        sequence,
        body: {
          systemId: r.cstring('system_id', 16),
          password: r.cstring('password', 9),
          systemType: r.cstring('system_type', 13),
          interfaceVersion: r.u8('interface_version'),
          addrTon: r.u8('addr_ton'),
          addrNpi: r.u8('addr_npi'),
          addressRange: r.cstring('address_range', 41),
        },
      };
    case 'bind_transmitter_resp':
    case 'bind_receiver_resp':
    case 'bind_transceiver_resp':
      if (r.done) return { command, status, sequence, body: { systemId: '', tlvs: [] } };
      return { command, status, sequence, body: { systemId: r.cstring('system_id', 16), tlvs: r.tlvs() } };
    case 'submit_sm':
    case 'deliver_sm': {
      const serviceType = r.cstring('service_type', 6);
      const sourceTon = r.u8('source_addr_ton');
      const sourceNpi = r.u8('source_addr_npi');
      const source = r.cstring('source_addr', 21);
      const destTon = r.u8('dest_addr_ton');
      const destNpi = r.u8('dest_addr_npi');
      const destination = r.cstring('destination_addr', 21);
      const esmClass = r.u8('esm_class');
      const protocolId = r.u8('protocol_id');
      const priority = r.u8('priority_flag');
      const scheduleDeliveryTime = r.cstring('schedule_delivery_time', 17);
      const validityPeriod = r.cstring('validity_period', 17);
      const registeredDelivery = r.u8('registered_delivery');
      const replaceIfPresent = r.u8('replace_if_present_flag');
      const dataCoding = r.u8('data_coding');
      const defaultMsgId = r.u8('sm_default_msg_id');
      const smLength = r.u8('sm_length');
      const shortMessage = r.bytes(smLength, 'short_message');
      return {
        command,
        status,
        sequence,
        body: {
          serviceType,
          sourceTon,
          sourceNpi,
          source,
          destTon,
          destNpi,
          destination,
          esmClass,
          protocolId,
          priority,
          scheduleDeliveryTime,
          validityPeriod,
          registeredDelivery,
          replaceIfPresent,
          dataCoding,
          defaultMsgId,
          shortMessage,
          tlvs: r.tlvs(),
        },
      };
    }
    case 'submit_sm_resp':
    case 'deliver_sm_resp':
      return { command, status, sequence, body: { messageId: r.done ? '' : r.cstring('message_id', 65) } };
    default:
      return { command, status, sequence };
  }
}

/** The first TLV with this tag, if there is one. */
export function findTlv(tlvs: Tlv[], tag: number): Buffer | undefined {
  return tlvs.find((t) => t.tag === tag)?.value;
}

/**
 * Splits a byte stream into whole PDUs. Feed it each chunk a socket gives; it returns the PDUs that are now
 * complete. A command_length below 16 or above `MAX_PDU_LENGTH` throws, because the stream cannot be trusted after it.
 */
export class PduReader {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const out: Buffer[] = [];
    while (this.pending.length >= 4) {
      const length = this.pending.readUInt32BE(0);
      if (length < HEADER || length > MAX_PDU_LENGTH) {
        const sequence = this.pending.length >= HEADER ? this.pending.readUInt32BE(12) : 0;
        throw new PduError(STATUS.ESME_RINVCMDLEN, sequence, `command_length ${length} is outside 16 to ${MAX_PDU_LENGTH}.`);
      }
      if (this.pending.length < length) break;
      out.push(Buffer.from(this.pending.subarray(0, length)));
      this.pending = this.pending.subarray(length);
    }
    return out;
  }
}
