import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodePdu, encodePdu, findTlv, PduError, PduReader, smBody, STATUS, statusName, TLV, type Pdu } from './pdu.js';

/** Bytes written out by hand from SMPP 3.4 section 4.1.1. */
const BIND_TRANSMITTER = Buffer.from(
  [
    '00000023', // command_length 35
    '00000002', // bind_transmitter
    '00000000', // command_status
    '00000001', // sequence_number
    '65736d65 00', // system_id "esme"
    '7365637265743038 00', // password "secret08"
    '00', // system_type ""
    '34', // interface_version 3.4
    '01', // addr_ton
    '01', // addr_npi
    '00', // address_range ""
  ]
    .join('')
    .replace(/\s/g, ''),
  'hex',
);

/** A submit_sm "Hi" from 2547 to 2548, asking for a receipt (section 4.4.1). */
const SUBMIT_SM = Buffer.from(
  [
    '0000002b', // command_length 43
    '00000004', // submit_sm
    '00000000',
    '00000007', // sequence_number 7
    '00', // service_type ""
    '01 01', // source ton, npi
    '32353437 00', // source_addr "2547"
    '01 01', // dest ton, npi
    '32353438 00', // destination_addr "2548"
    '00 00 00', // esm_class, protocol_id, priority_flag
    '00 00', // schedule_delivery_time "", validity_period ""
    '01', // registered_delivery
    '00 00 00', // replace_if_present, data_coding, sm_default_msg_id
    '02 4869', // sm_length 2, "Hi"
  ]
    .join('')
    .replace(/\s/g, ''),
  'hex',
);

describe('SMPP codec', () => {
  it('reads a bind_transmitter written from the specification', () => {
    assert.equal(BIND_TRANSMITTER.length, 35);
    const pdu = decodePdu(BIND_TRANSMITTER);
    assert.equal(pdu.command, 'bind_transmitter');
    assert.equal(pdu.sequence, 1);
    if (pdu.command !== 'bind_transmitter') return;
    assert.deepEqual(pdu.body, { systemId: 'esme', password: 'secret08', systemType: '', interfaceVersion: 0x34, addrTon: 1, addrNpi: 1, addressRange: '' });
    assert.deepEqual(encodePdu(pdu), BIND_TRANSMITTER);
  });

  it('reads a submit_sm written from the specification, and writes the same bytes', () => {
    const pdu = decodePdu(SUBMIT_SM);
    assert.equal(pdu.command, 'submit_sm');
    if (pdu.command !== 'submit_sm') return;
    assert.equal(pdu.sequence, 7);
    assert.equal(pdu.body.source, '2547');
    assert.equal(pdu.body.destination, '2548');
    assert.equal(pdu.body.registeredDelivery, 1);
    assert.equal(pdu.body.shortMessage.toString('latin1'), 'Hi');
    assert.deepEqual(encodePdu(pdu), SUBMIT_SM);
  });

  it('round-trips each PDU Telco Sim uses, TLVs included', () => {
    const pdus: Pdu[] = [
      { command: 'bind_transceiver_resp', status: 0, sequence: 2, body: { systemId: 'TelcoSim', tlvs: [{ tag: TLV.sc_interface_version, value: Buffer.from([0x34]) }] } },
      { command: 'submit_sm_resp', status: 0, sequence: 3, body: { messageId: 'a1b2c3d4e5' } },
      { command: 'deliver_sm', status: 0, sequence: 4, body: smBody({ source: '2548', destination: '2547', esmClass: 4, shortMessage: Buffer.from('id:1 stat:DELIVRD'), tlvs: [{ tag: TLV.message_state, value: Buffer.from([2]) }] }) },
      { command: 'deliver_sm_resp', status: 0, sequence: 4, body: { messageId: '' } },
      { command: 'enquire_link', status: 0, sequence: 5 },
      { command: 'unbind_resp', status: 0, sequence: 6 },
      { command: 'generic_nack', status: STATUS.ESME_RINVCMDID, sequence: 9 },
    ];
    for (const pdu of pdus) assert.deepEqual(decodePdu(encodePdu(pdu)), pdu);
    const deliver = decodePdu(encodePdu(pdus[2]!));
    if (deliver.command === 'deliver_sm') assert.deepEqual(findTlv(deliver.body.tlvs, TLV.message_state), Buffer.from([2]));
  });

  it('leaves out the body of a refused bind or submit', () => {
    const resp = encodePdu({ command: 'submit_sm_resp', status: STATUS.ESME_RINVBNDSTS, sequence: 1, body: { messageId: 'x' } });
    assert.equal(resp.length, 16);
    const decoded = decodePdu(resp);
    assert.equal(decoded.command === 'submit_sm_resp' && decoded.body.messageId, '');
    assert.equal(encodePdu({ command: 'bind_transmitter_resp', status: STATUS.ESME_RINVPASWD, sequence: 1, body: { systemId: 'x', tlvs: [] } }).length, 16);
  });

  it('refuses an unknown command, a short body and a field that is too long, with the sequence number', () => {
    const unknown = Buffer.from('0000001000000103000000000000002a', 'hex');
    assert.throws(() => decodePdu(unknown), (e: unknown) => e instanceof PduError && e.status === STATUS.ESME_RINVCMDID && e.sequence === 42);
    const short = Buffer.from(SUBMIT_SM.subarray(0, 30));
    short.writeUInt32BE(30, 0);
    assert.throws(() => decodePdu(short), (e: unknown) => e instanceof PduError && e.status === STATUS.ESME_RINVCMDLEN && e.sequence === 7);
    const long = encodePdu({ command: 'bind_transmitter', status: 0, sequence: 3, body: { systemId: 'a-system-id-that-is-too-long', password: '', systemType: '', interfaceVersion: 0x34, addrTon: 0, addrNpi: 0, addressRange: '' } });
    assert.throws(() => decodePdu(long), (e: unknown) => e instanceof PduError && e.status === STATUS.ESME_RINVMSGLEN);
  });

  it('splits a stream into PDUs however it is chunked', () => {
    const stream = Buffer.concat([BIND_TRANSMITTER, SUBMIT_SM]);
    const reader = new PduReader();
    const out: Buffer[] = [];
    for (let i = 0; i < stream.length; i += 5) out.push(...reader.push(stream.subarray(i, i + 5)));
    assert.deepEqual(out, [BIND_TRANSMITTER, SUBMIT_SM]);
  });

  it('refuses a command_length outside 16 bytes to 64 KB', () => {
    assert.throws(() => new PduReader().push(Buffer.from('0000000400000015', 'hex')), PduError);
    assert.throws(() => new PduReader().push(Buffer.from('7fffffff00000015', 'hex')), PduError);
  });

  it('names statuses', () => {
    assert.equal(statusName(STATUS.ESME_RINVPASWD), 'ESME_RINVPASWD');
    assert.equal(statusName(0x45), '0x00000045');
  });
});
