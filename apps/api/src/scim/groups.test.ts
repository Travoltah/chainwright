import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from '../errors.js';
import { readGroup, readGroupFilter, readGroupPatch } from './groups.js';
import { PATCH_SCHEMA } from './users.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const scimType = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ApiError);
    return (err.details as { scimType?: string } | undefined)?.scimType;
  }
  assert.fail('expected an error');
};

describe('SCIM groups', () => {
  it('reads a whole group', () => {
    assert.deepEqual(readGroup({ displayName: ' QA ', members: [{ value: A.toUpperCase(), display: 'x' }] }), { displayName: 'QA', externalId: null, members: [A] });
    assert.equal(scimType(() => readGroup({})), 'invalidValue');
    assert.equal(scimType(() => readGroup({ displayName: 'QA', members: [{ value: 'nope' }] })), 'invalidValue');
  });

  it('reads member changes as Entra ID and Okta send them', () => {
    const ops = (...Operations: unknown[]) => readGroupPatch({ schemas: [PATCH_SCHEMA], Operations });
    assert.deepEqual(ops({ op: 'Add', path: 'members', value: [{ value: A }] }).members, [{ kind: 'add', ids: [A] }]);
    assert.deepEqual(ops({ op: 'Remove', path: `members[value eq "${B}"]` }).members, [{ kind: 'remove', ids: [B] }]);
    assert.deepEqual(ops({ op: 'remove', path: 'members', value: [{ value: A }] }).members, [{ kind: 'remove', ids: [A] }]);
    assert.deepEqual(ops({ op: 'remove', path: 'members' }).members, [{ kind: 'removeAll' }]);
    assert.deepEqual(ops({ op: 'replace', path: 'members', value: [{ value: B }] }).members, [{ kind: 'set', ids: [B] }]);
    assert.deepEqual(ops({ op: 'replace', value: { id: A, displayName: 'New' } }), { fields: { displayName: 'New' }, members: [] });
    assert.equal(scimType(() => ops({ op: 'remove', path: 'displayName' })), 'mutability');
    assert.equal(scimType(() => ops({ op: 'remove' })), 'noTarget');
  });

  it('reads the filters directories look groups up with', () => {
    assert.deepEqual(readGroupFilter('displayName eq "QA team"'), { displayName: 'QA team' });
    assert.deepEqual(readGroupFilter('externalId eq "g1"'), { externalId: 'g1' });
    assert.equal(scimType(() => readGroupFilter('userName eq "a"')), 'invalidFilter');
  });
});
