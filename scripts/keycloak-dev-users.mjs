#!/usr/bin/env node
/**
 * Creates one local test user per Chainwright role in the chainwright realm (dev-viewer, dev-runner, dev-author,
 * dev-admin, dev-owner), each with a new random password, and prints them once. Running it again resets the
 * passwords. For local development only: production users come from your identity provider.
 *
 *   npm run keycloak:dev-users                 # roles: all five
 *   npm run keycloak:dev-users -- viewer admin # only these
 *
 * Reads KEYCLOAK_ADMIN_PASSWORD from the environment or deploy/compose/.env; KEYCLOAK_URL defaults to
 * http://localhost:8080.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ROLES = ['viewer', 'runner', 'author', 'admin', 'owner'];
const REALM = 'chainwright';
const API_CLIENT = 'chainwright-api';
const base = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function adminPassword() {
  if (process.env.KEYCLOAK_ADMIN_PASSWORD) return process.env.KEYCLOAK_ADMIN_PASSWORD;
  try {
    const line = readFileSync('deploy/compose/.env', 'utf8').split(/\r?\n/).find((l) => l.startsWith('KEYCLOAK_ADMIN_PASSWORD='));
    const value = line?.slice('KEYCLOAK_ADMIN_PASSWORD='.length).trim().replace(/^"(.*)"$/, '$1');
    if (value) return value;
  } catch {
    // No .env: fall through.
  }
  return fail('KEYCLOAK_ADMIN_PASSWORD is not set. Set it in deploy/compose/.env (the value Keycloak started with), or in the environment.');
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((r) => !ROLES.includes(r));
if (unknown.length > 0) fail(`Unknown role(s): ${unknown.join(', ')}. Roles are ${ROLES.join(', ')}.`);
const roles = wanted.length > 0 ? wanted : ROLES;

async function call(method, path, token, body, form) {
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : body ? { 'content-type': 'application/json' } : {}),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    return fail(`Cannot reach Keycloak at ${base}. Start it with: docker compose -f deploy/compose/docker-compose.yml up -d keycloak`);
  }
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, location: res.headers.get('location') };
}

const login = await call('POST', '/realms/master/protocol/openid-connect/token', undefined, undefined, {
  grant_type: 'password',
  client_id: 'admin-cli',
  username: 'admin',
  password: adminPassword(),
});
if (login.status !== 200) fail('Keycloak refused the admin password. Check KEYCLOAK_ADMIN_PASSWORD matches the one Keycloak first started with.');
const token = login.body.access_token;

const realm = `/admin/realms/${REALM}`;
const clients = await call('GET', `${realm}/clients?clientId=${API_CLIENT}`, token);
if (clients.status === 404) fail(`The ${REALM} realm does not exist. Keycloak imports it on first start from deploy/compose/keycloak; recreate the keycloak container.`);
const client = clients.body?.[0];
if (!client) fail(`The ${REALM} realm has no ${API_CLIENT} client. Recreate the keycloak container so it imports deploy/compose/keycloak/chainwright-realm.json.`);

const rows = [];
for (const role of roles) {
  const username = `dev-${role}`;
  const password = randomBytes(12).toString('base64url');
  let user = (await call('GET', `${realm}/users?exact=true&username=${username}`, token)).body?.[0];
  if (!user) {
    const created = await call('POST', `${realm}/users`, token, {
      username,
      enabled: true,
      firstName: 'Dev',
      lastName: role[0].toUpperCase() + role.slice(1),
      email: `${username}@example.invalid`,
      emailVerified: true,
    });
    if (created.status !== 201) fail(`Could not create ${username} (HTTP ${created.status}).`);
    user = (await call('GET', `${realm}/users?exact=true&username=${username}`, token)).body[0];
  }
  const reset = await call('PUT', `${realm}/users/${user.id}/reset-password`, token, { type: 'password', value: password, temporary: false });
  if (reset.status !== 204) fail(`Could not set the password of ${username} (HTTP ${reset.status}).`);
  const roleRep = (await call('GET', `${realm}/clients/${client.id}/roles/${role}`, token)).body;
  const assigned = await call('POST', `${realm}/users/${user.id}/role-mappings/clients/${client.id}`, token, [roleRep]);
  if (assigned.status !== 204) fail(`Could not give ${username} the ${role} role (HTTP ${assigned.status}).`);
  rows.push([username, password, role]);
}

console.log(`Test users in the ${REALM} realm (local development only; passwords are shown once):\n`);
for (const [username, password, role] of rows) console.log(`  ${username.padEnd(12)} ${password}   ${role}`);
console.log('\nSign in at http://localhost:3001. Run this again to reset the passwords.');
