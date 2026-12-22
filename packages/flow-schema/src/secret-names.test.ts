/** Secret references in data (ADR 0047) and `data: { set }`. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow } from './parse.js';
import { isDataQuery, isDataSetRef } from './schema.js';
import { dataSecretNames, findDataSecretProblems, isSecretKey, secretRef } from './secret-names.js';

const step = 'steps:\n  - { id: s, channel: api, request: { url: "http://x/${data.msisdn}" } }\n';

describe('secret references in data', () => {
  it('reads secret:<name> cells and refuses names that are not secret names', () => {
    assert.equal(secretRef('secret:agent_07_pin'), 'agent_07_pin');
    assert.equal(secretRef(' secret:pin '), 'pin');
    assert.deepEqual(secretRef('secret:Agent PIN'), { invalid: 'Agent PIN' });
    assert.equal(secretRef('1234'), undefined);
    assert.equal(secretRef(1234), undefined);
    assert.deepEqual(dataSecretNames([{ pin: 'secret:b' }, { pin: 'secret:a', x: 'secret:b' }, { pin: '1' }]), ['a', 'b']);
    assert.ok(isSecretKey('agentPin') && isSecretKey('password') && !isSecretKey('pinLength'));
  });

  it('refuses secret values in columns that name secrets, and invalid references, naming the row', () => {
    const problems = findDataSecretProblems(
      [
        { _label: 'Agent 7', msisdn: '254700000001', pin: 'secret:agent_07_pin' },
        { msisdn: '254700000002', pin: '1234' },
        { msisdn: '254700000003', pin: '', password: 'secret:Bad Name' },
        { msisdn: '254700000004', pinLength: 4 },
      ],
      'Data set agents',
    );
    assert.deepEqual(
      problems.map((p) => [p.row, p.column]),
      [
        [1, 'pin'],
        [2, 'password'],
      ],
    );
    assert.match(problems[0]?.message ?? '', /^Data set agents row 2: "pin" looks like a secret value\. .*CW_SECRET_PIN.*secret:pin/);
    assert.match(problems[1]?.message ?? '', /^Data set agents row 3: "password" refers to the secret "Bad Name", which is not a valid secret name/);
  });

  it('refuses secret values in inline data rows', () => {
    const { flow, issues } = parseFlow(`flow: X\nid: x\ndata:\n  - { msisdn: "1", pin: "1234" }\n  - { msisdn: "2", pin: "secret:pin_2" }\n${step}`);
    assert.equal(flow, undefined);
    assert.ok(issues.some((i) => i.level === 'error' && i.path === 'data[0].pin' && /looks like a secret value/.test(i.message)), JSON.stringify(issues));
    assert.equal(issues.filter((i) => i.level === 'error').length, 1);
  });
});

describe('data: { set }', () => {
  it('names a data set, and explains bad names and unknown shapes', () => {
    const ok = parseFlow(`flow: X\nid: x\ndata: { set: agents_ke }\n${step}`);
    assert.ok(ok.flow, JSON.stringify(ok.issues));
    assert.ok(isDataSetRef(ok.flow.data) && !isDataQuery(ok.flow.data));
    assert.equal(isDataSetRef(ok.flow.data) ? ok.flow.data.set : '', 'agents_ke');

    const bad = parseFlow(`flow: X\nid: x\ndata: { set: Agents KE }\n${step}`);
    assert.match(bad.issues.map((i) => i.message).join('\n'), /Data set names use lower-case letters, digits, "-" and "_"/);
    const unknown = parseFlow(`flow: X\nid: x\ndata: { sets: agents }\n${step}`);
    assert.match(unknown.issues.map((i) => i.message).join('\n'), /data must be a dataset file name, a list of rows, a data set \(\{ set: customers \}\), a pool \(\{ pool: agents \}\) or a database query/);
  });
});
