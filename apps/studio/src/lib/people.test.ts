import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { personBody, personErrors, personNotice, rolesUpTo } from './people.ts';

describe('people in a project', () => {
  it('offers the roles up to your own', () => {
    assert.deepEqual(rolesUpTo('viewer'), ['viewer']);
    assert.deepEqual(rolesUpTo('admin'), ['viewer', 'runner', 'author', 'admin']);
    assert.deepEqual(rolesUpTo('owner'), ['viewer', 'runner', 'author', 'admin', 'owner']);
  });

  it('checks the username and role before sending them, as Keycloak stores usernames', () => {
    assert.deepEqual(personBody(' Alice ', 'author'), { username: 'alice', role: 'author' });
    assert.deepEqual(personBody('', 'author'), { errors: { fields: { username: "Enter the person's username, as Keycloak shows it." }, general: [] } });
    const bad = personBody('al ice', 'boss');
    assert.ok('errors' in bad);
    assert.match(bad.errors.fields['username'] ?? '', /"al ice" is not a Keycloak username/);
    assert.equal(bad.errors.fields['role'], 'Choose a role.');
  });

  it("puts the API's refusals next to the field they are about", () => {
    const above = { error: { message: 'You cannot give the owner role in this project, because your own role here is admin.' } };
    assert.deepEqual(personErrors(403, above).fields, { role: above.error.message });
    const higher = { error: { message: 'olga has the owner role in this project, above your admin role, so only someone with the owner role or higher can change it.' } };
    assert.deepEqual(personErrors(403, higher).general, [higher.error.message]);
    assert.deepEqual(personErrors(400, { error: { message: '"x y" is not a Keycloak username.' } }).fields, { username: '"x y" is not a Keycloak username.' });
    assert.deepEqual(personErrors(502, {}).general, ['The API answered 502. Try again.']);
  });

  it('says what changed', () => {
    assert.equal(personNotice('given', 'alice', 'author'), 'alice now has the Author role in this project.');
    assert.equal(personNotice('removed', 'alice', undefined), 'alice has their usual role in this project again.');
    assert.equal(personNotice('given', undefined, 'author'), null);
    assert.equal(personNotice('given', 'alice', 'boss'), null);
  });
});
