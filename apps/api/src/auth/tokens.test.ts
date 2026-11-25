import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canAccessProject, canGrant, type Principal } from './principal.js';
import { displayPrefix, generateToken, hashToken, parseAuthorization, roleAtLeast, sameToken } from './tokens.js';

const principal = (role: Principal['role'], projectId: string | null): Principal => ({
  kind: 'token',
  id: 't',
  role,
  projectId,
  actor: 'token:t',
});

describe('API token helpers', () => {
  it('generates distinct cwt_ tokens with 256 random bits', () => {
    const a = generateToken();
    const b = generateToken();
    assert.match(a, /^cwt_[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
  });

  it('hashes to 64 hex characters and never returns the token', () => {
    const token = generateToken();
    const hash = hashToken(token);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(hash, hashToken(token));
    assert.ok(!hash.includes(token.slice(4)));
  });

  it('shows only a short prefix', () => {
    assert.equal(displayPrefix('cwt_ABCDEFGHijklmnop'), 'cwt_ABCDEFGH');
  });

  it('compares tokens of different lengths without throwing', () => {
    assert.equal(sameToken('cwt_a', 'cwt_a'), true);
    assert.equal(sameToken('cwt_a', 'cwt_ab'), false);
  });

  it('orders roles viewer < runner < author < admin < owner', () => {
    assert.ok(roleAtLeast('owner', 'admin'));
    assert.ok(roleAtLeast('admin', 'admin'));
    assert.ok(!roleAtLeast('author', 'admin'));
    assert.ok(roleAtLeast('runner', 'viewer'));
    assert.ok(!roleAtLeast('viewer', 'runner'));
  });

  it('reads Bearer headers and rejects other forms', () => {
    assert.deepEqual(parseAuthorization(undefined), { kind: 'missing' });
    assert.deepEqual(parseAuthorization('  '), { kind: 'missing' });
    assert.deepEqual(parseAuthorization('Bearer cwt_x'), { kind: 'bearer', token: 'cwt_x' });
    assert.deepEqual(parseAuthorization('bearer   cwt_x '), { kind: 'bearer', token: 'cwt_x' });
    assert.deepEqual(parseAuthorization('Basic dXNlcjpwYXNz'), { kind: 'malformed' });
    assert.deepEqual(parseAuthorization('Bearer a b'), { kind: 'malformed' });
    assert.deepEqual(parseAuthorization('cwt_x'), { kind: 'malformed' });
  });

  it('lets callers grant only their own role or lower, inside their own scope', () => {
    assert.ok(canGrant(principal('admin', null), 'admin', null));
    assert.ok(canGrant(principal('admin', null), 'viewer', 'p1'));
    assert.ok(!canGrant(principal('admin', null), 'owner', null));
    assert.ok(canGrant(principal('admin', 'p1'), 'runner', 'p1'));
    assert.ok(!canGrant(principal('admin', 'p1'), 'runner', 'p2'));
    assert.ok(!canGrant(principal('admin', 'p1'), 'runner', null));
  });

  it('limits project-scoped callers to their project', () => {
    assert.ok(canAccessProject(principal('viewer', null), 'p1'));
    assert.ok(canAccessProject(principal('viewer', 'p1'), 'p1'));
    assert.ok(!canAccessProject(principal('viewer', 'p1'), 'p2'));
  });
});
