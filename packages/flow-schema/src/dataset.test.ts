import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DatasetError,
  findMissingDataKeys,
  parseCsv,
  parseDatasetText,
  referencedDataKeys,
  rowLabel,
  splitDataRef,
} from './dataset.js';
import { parseFlow } from './parse.js';

describe('parseCsv', () => {
  it('reads a header and rows, with quotes, commas and line breaks inside quotes', () => {
    const text = '﻿msisdn,name,note\r\n254700000001,"Okoth, J","said ""hi""\nthen left"\r\n254700000002,Wanjiru,\n';
    assert.deepEqual(parseCsv(text), [
      { msisdn: '254700000001', name: 'Okoth, J', note: 'said "hi"\nthen left' },
      { msisdn: '254700000002', name: 'Wanjiru', note: '' },
    ]);
  });

  it('skips blank lines and accepts a last line without a line break', () => {
    assert.deepEqual(parseCsv('a,b\n\n1,2\n\n3,4'), [
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ]);
  });

  it('reports problems with line numbers', () => {
    assert.throws(() => parseCsv('a,b\n1,2\n3\n'), /CSV line 3 has 1 value\(s\) but the header has 2/);
    assert.throws(() => parseCsv('a,b\n"1,2\n'), /quoted value is not closed/);
    assert.throws(() => parseCsv('a,a\n1,2\n'), /column "a" twice/);
    assert.throws(() => parseCsv('a,\n1,2\n'), /column 2 has no name/);
    assert.throws(() => parseCsv(''), /empty/);
    assert.throws(() => parseCsv('a,b\n'), /no data rows/);
  });
});

describe('parseDatasetText', () => {
  const named = 'active_wallet:\n  - { msisdn: "1" }\nsuspended:\n  - { msisdn: "2" }\n';

  it('reads lists and named sets from YAML and JSON', () => {
    assert.deepEqual(parseDatasetText('- { msisdn: "1" }\n- { msisdn: "2" }\n', 'rows.yaml'), [{ msisdn: '1' }, { msisdn: '2' }]);
    assert.deepEqual(parseDatasetText(named, 'subs.yml', 'suspended'), [{ msisdn: '2' }]);
    assert.deepEqual(parseDatasetText('[{"amount": 500}]', 'rows.json'), [{ amount: 500 }]);
  });

  it('explains selector mistakes', () => {
    assert.throws(() => parseDatasetText(named, 'subs.yaml'), /has named sets \(active_wallet, suspended\); pick one with "#name"/);
    assert.throws(() => parseDatasetText(named, 'subs.yaml', 'nope'), /no set named "nope" \(available: active_wallet, suspended\)/);
    assert.throws(() => parseDatasetText('- {a: 1}', 'rows.yaml', 'x'), /single list of rows; remove "#x"/);
    assert.throws(() => parseDatasetText('a\n1\n', 'rows.csv', 'x'), /CSV files have no named sets/);
  });

  it('rejects unusable content', () => {
    assert.throws(() => parseDatasetText('[]', 'rows.json'), /has no rows/);
    assert.throws(() => parseDatasetText('- 1\n', 'rows.yaml'), /row 1 must be a set of name: value pairs/);
    assert.throws(() => parseDatasetText('x', 'rows.txt'), DatasetError);
    assert.throws(() => parseDatasetText('a: [1', 'rows.yaml'), /not valid YAML/);
  });
});

describe('helpers', () => {
  it('splits a dataset reference', () => {
    assert.deepEqual(splitDataRef('datasets/subs.yaml#active'), { file: 'datasets/subs.yaml', selector: 'active' });
    assert.deepEqual(splitDataRef('datasets/subs.csv'), { file: 'datasets/subs.csv' });
  });

  it('labels rows', () => {
    assert.equal(rowLabel({ _label: 'Premium wallet' }, 0), 'Premium wallet');
    assert.equal(rowLabel({ msisdn: '1' }, 2), 'row 3');
  });

  it('finds data keys the flow reads and rows that lack them', () => {
    const { flow } = parseFlow(
      [
        'flow: X',
        'id: x',
        'steps:',
        '  - id: a',
        '    channel: api',
        '    request: { url: "${env.api}/w/${data.msisdn}?t=${data.tier}" }',
        '    assert: { body.balance: "${data.balance - 1}" }',
      ].join('\n'),
    );
    assert.ok(flow);
    const keys = referencedDataKeys(flow);
    assert.deepEqual([...keys].sort(), ['balance', 'msisdn', 'tier']);
    assert.deepEqual(
      findMissingDataKeys([{ msisdn: '1', tier: 'gold', balance: 5 }, { _label: 'No tier', msisdn: '2', balance: 1 }], keys),
      [{ row: 2, label: 'No tier', key: 'tier' }],
    );
    assert.deepEqual(findMissingDataKeys([{ msisdn: '2', balance: 1 }], keys, { tier: 'basic' }), []);
  });

  it('accepts inline rows in a flow and warns about missing columns', () => {
    const { flow, issues } = parseFlow(
      [
        'flow: X',
        'id: x',
        'data:',
        '  - { msisdn: "1", amount: 100 }',
        '  - { msisdn: "2" }',
        'steps:',
        '  - id: a',
        '    channel: web',
        '    intent: Send ${data.amount} to ${data.msisdn}',
      ].join('\n'),
    );
    assert.ok(flow, 'warnings do not block the flow');
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.level, 'warning');
    assert.equal(issues[0]?.line, 5);
    assert.equal(issues[0]?.message, 'Row 2 has no "amount", which the steps read as ${data.amount}');
  });

  it('rejects an empty inline dataset', () => {
    const { issues } = parseFlow('flow: X\nid: x\ndata: []\nsteps:\n  - { id: a, channel: web, intent: go }\n');
    assert.match(issues[0]?.message ?? '', /at least one row/);
  });
});
