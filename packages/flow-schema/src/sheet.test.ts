import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow } from './parse.js';
import { channelFromLabel, describeCheck, flowIdFrom, flowRows, stepIdFrom } from './sheet.js';

describe('flows as sheet rows (15.1)', () => {
  it('put checks in words', () => {
    assert.equal(describeCheck('status', 200), 'status is 200');
    assert.equal(describeCheck('body.ref', 'exists'), 'body.ref exists');
    assert.equal(describeCheck('body.old', 'absent'), 'body.old is absent');
    assert.equal(describeCheck('text', 'contains:Paid KES'), 'text contains Paid KES');
    assert.equal(describeCheck('body.n', 'lt: 3'), 'body.n is less than 3');
    assert.equal(describeCheck('body.items', [1, 2]), 'body.items is [1,2]');
  });

  it('give one row per step, setup and teardown included, and read channels back from their words', () => {
    const { flow } = parseFlow(
      'flow: Cash-out\nid: payments.cash-out\nsetup:\n  - id: seed\n    channel: db\n    intent: Give the agent float\nsteps:\n  - id: dial\n    name: The customer dials\n    channel: ussd\n    intent: Dial and confirm\n    expect: { finalScreen: "contains:Success" }\nteardown:\n  - id: undo\n    channel: api\n    intent: Reverse it\n',
    );
    assert.ok(flow);
    const rows = flowRows(flow, 'flows\\payments\\cash-out.flow.yaml');
    assert.deepEqual(rows.map((r) => [r.part, r.stepId, r.channel, r.expected]), [
      ['Setup', 'seed', 'Database', ''],
      ['Steps', 'dial', 'USSD', 'finalScreen contains Success'],
      ['Teardown', 'undo', 'API', ''],
    ]);
    assert.equal(rows[0]?.file, 'flows/payments/cash-out.flow.yaml');
    assert.deepEqual([channelFromLabel('USSD'), channelFromLabel(' database '), channelFromLabel('api'), channelFromLabel('fax')], ['ussd', 'db', 'api', undefined]);
  });
});

describe('ids from names (15.1b)', () => {
  it('turn names into flow and step ids that pass the id rules', () => {
    assert.equal(flowIdFrom('Agent cash-out (KE)'), 'agent-cash-out-ke');
    assert.equal(flowIdFrom('Payments.Cash out'), 'payments.cash-out');
    assert.equal(flowIdFrom('2FA login'), 'fa-login');
    assert.equal(flowIdFrom('!!!'), 'imported-test');
    assert.equal(stepIdFrom('The customer dials *123#'), 'the_customer_dials_123');
    assert.equal(stepIdFrom('1. Open the page'), 'open_the_page');
    assert.equal(stepIdFrom('???'), 'step');
  });
});
