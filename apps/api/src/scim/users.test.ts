import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from '../errors.js';
import { PATCH_SCHEMA, readFilter, readPatch, readUser } from './users.js';

const scimType = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ApiError);
    return (err.details as { scimType?: string } | undefined)?.scimType;
  }
  assert.fail('expected an error');
};

describe('SCIM users', () => {
  it('reads a whole user, keeping what Chainwright needs', () => {
    assert.deepEqual(
      readUser({ userName: ' Ann@Example.test ', name: { givenName: 'Ann' }, emails: [{ value: 'home@x', type: 'home' }, { value: 'work@x', type: 'work' }], active: 'True', roles: [] }),
      { userName: 'ann@example.test', externalId: null, displayName: null, givenName: 'Ann', familyName: null, email: 'work@x', active: true },
    );
    assert.equal(readUser({ userName: 'ann' }).active, true, 'active by default');
    assert.equal(scimType(() => readUser({ userName: 'has space' })), 'invalidValue');
    assert.equal(scimType(() => readUser([])), 'invalidSyntax');
  });

  it('reads patches as Entra ID and Okta send them', () => {
    const ops = (...Operations: unknown[]) => readPatch({ schemas: [PATCH_SCHEMA], Operations });
    assert.deepEqual(ops({ op: 'Replace', path: 'active', value: 'False' }), { active: false });
    assert.deepEqual(ops({ op: 'replace', value: { active: true, displayName: 'Ann' } }), { active: true, displayName: 'Ann' });
    assert.deepEqual(ops({ op: 'Add', path: 'emails[type eq "work"].value', value: 'a@x' }, { op: 'replace', path: 'name.familyName', value: 'Lee' }), {
      email: 'a@x',
      familyName: 'Lee',
    });
    assert.deepEqual(ops({ op: 'remove', path: 'externalId' }), { externalId: null });
    assert.deepEqual(ops({ op: 'replace', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department', value: 'x' }), {}, 'ignores what it does not keep');
    assert.equal(scimType(() => ops({ op: 'remove', path: 'userName' })), 'mutability');
    assert.equal(scimType(() => ops({ op: 'move', path: 'active' })), 'invalidSyntax');
    assert.equal(scimType(() => readPatch({})), 'invalidSyntax');
  });

  it('reads the filters directories look people up with', () => {
    assert.equal(readFilter(undefined), undefined);
    assert.deepEqual(readFilter('userName eq "Ann"'), { userName: 'ann' });
    assert.deepEqual(readFilter('externalId EQ "a\\"b"'), { externalId: 'a"b' });
    assert.equal(scimType(() => readFilter('userName sw "a"')), 'invalidFilter');
  });
});
