#!/usr/bin/env node
/**
 * Adds your organisation's identity provider to the chainwright realm (build plan 23.3c, ADR 0070), so people sign in
 * to Chainwright with their company account: Keycloak passes the sign-in to your provider (brokering). Running it
 * again updates the provider.
 *
 *   # OpenID Connect (Entra ID, Okta, Google Workspace, another Keycloak, ...): the client secret comes from the
 *   # environment variable named by --client-secret-env (default CW_IDP_CLIENT_SECRET), never the command line.
 *   npm run keycloak:identity-provider -- --alias acme --name "Acme" \
 *     --oidc https://login.acme.example/v2.0 --client-id chainwright --role viewer
 *
 *   # SAML 2.0, from the provider's metadata
 *   npm run keycloak:identity-provider -- --alias acme --name "Acme" --saml-metadata https://idp.acme.example/metadata
 *
 *   # Remove it again
 *   npm run keycloak:identity-provider -- --remove acme
 *
 * --role gives everyone who signs in through the provider that Chainwright role on first sign-in (viewer, runner,
 * author, admin, owner); without it they have none until an admin gives them one. Reads KEYCLOAK_ADMIN_PASSWORD from
 * the environment or deploy/compose/.env; KEYCLOAK_URL defaults to http://localhost:8080.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REALM = 'chainwright';
export const API_CLIENT = 'chainwright-api';
const ROLES = ['viewer', 'runner', 'author', 'admin', 'owner'];
const ALIAS = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ROLE_MAPPER = 'chainwright-role';

export class UsageError extends Error {}

/** Reads the command line into what to do. Throws UsageError with a plain message. */
export function parseArgs(argv, env = process.env) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`"${arg}" is not an option. Options start with --, for example --alias acme.`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${key} needs a value.`);
    flags[key] = value;
    i++;
  }
  const known = ['alias', 'name', 'oidc', 'saml-metadata', 'client-id', 'client-secret-env', 'role', 'remove'];
  const unknown = Object.keys(flags).filter((k) => !known.includes(k));
  if (unknown.length > 0) throw new UsageError(`Unknown option(s): ${unknown.map((k) => `--${k}`).join(', ')}. Options are ${known.map((k) => `--${k}`).join(', ')}.`);
  if (flags.remove !== undefined) {
    if (!ALIAS.test(flags.remove)) throw new UsageError(`"${flags.remove}" is not an identity provider alias.`);
    return { action: 'remove', alias: flags.remove };
  }
  if (!flags.alias || !ALIAS.test(flags.alias)) {
    throw new UsageError('--alias is required: a short name for the provider in lowercase letters, digits, - and _, for example --alias acme. It becomes part of the redirect URI.');
  }
  if ((flags.oidc === undefined) === (flags['saml-metadata'] === undefined)) {
    throw new UsageError('Give exactly one of --oidc <issuer URL> (OpenID Connect) or --saml-metadata <metadata URL> (SAML 2.0).');
  }
  const url = flags.oidc ?? flags['saml-metadata'];
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new UsageError(`"${url}" is not a URL. Give the full address, starting with https://.`);
  if (flags.role !== undefined && !ROLES.includes(flags.role)) throw new UsageError(`--role must be one of ${ROLES.join(', ')}, not "${flags.role}".`);
  const out = { action: 'add', alias: flags.alias, name: flags.name ?? flags.alias, role: flags.role };
  if (flags.oidc !== undefined) {
    if (!flags['client-id']) throw new UsageError('--client-id is required with --oidc: the id of the client you registered for Chainwright at your provider.');
    const secretEnv = flags['client-secret-env'] ?? 'CW_IDP_CLIENT_SECRET';
    const secret = env[secretEnv];
    if (!secret) throw new UsageError(`Set ${secretEnv} to the client secret your provider gave Chainwright's client. It is read from the environment so it stays out of your shell history.`);
    return { ...out, type: 'oidc', issuer: flags.oidc.replace(/\/+$/, ''), clientId: flags['client-id'], clientSecret: secret };
  }
  if (flags['client-id'] !== undefined) throw new UsageError('--client-id is only for --oidc providers.');
  return { ...out, type: 'saml', metadataUrl: flags['saml-metadata'] };
}

/** The Keycloak identity provider for a request, from the configuration Keycloak read from the provider. */
export function identityProvider(request, imported) {
  const common = { alias: request.alias, displayName: request.name, enabled: true, trustEmail: true, firstBrokerLoginFlowAlias: 'first broker login' };
  if (request.type === 'oidc') {
    return {
      ...common,
      providerId: 'oidc',
      config: {
        ...imported,
        clientId: request.clientId,
        clientSecret: request.clientSecret,
        clientAuthMethod: 'client_secret_post',
        defaultScope: 'openid profile email',
        validateSignature: 'true',
        useJwksUrl: 'true',
        pkceEnabled: 'true',
        pkceMethod: 'S256',
        syncMode: 'IMPORT',
      },
    };
  }
  return {
    ...common,
    providerId: 'saml',
    config: { ...imported, principalType: 'SUBJECT', nameIDPolicyFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent', syncMode: 'IMPORT' },
  };
}

/** The mapper that gives everyone signing in through the provider a Chainwright role. */
export function roleMapper(alias, role) {
  return { name: ROLE_MAPPER, identityProviderAlias: alias, identityProviderMapper: 'oidc-hardcoded-role-idp-mapper', config: { syncMode: 'INHERIT', role: `${API_CLIENT}.${role}` } };
}

function adminPassword(env) {
  if (env.KEYCLOAK_ADMIN_PASSWORD) return env.KEYCLOAK_ADMIN_PASSWORD;
  try {
    const line = readFileSync('deploy/compose/.env', 'utf8').split(/\r?\n/).find((l) => l.startsWith('KEYCLOAK_ADMIN_PASSWORD='));
    const value = line?.slice('KEYCLOAK_ADMIN_PASSWORD='.length).trim().replace(/^"(.*)"$/, '$1');
    if (value) return value;
  } catch {
    // No .env: fall through.
  }
  throw new UsageError('KEYCLOAK_ADMIN_PASSWORD is not set. Set it in deploy/compose/.env (the value Keycloak started with), or in the environment.');
}

/** Adds, updates or removes the provider; returns the lines to print. */
export async function run(request, env = process.env, fetchImpl = fetch) {
  const base = (env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  const call = async (method, path, token, body, form) => {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(form ? { body: new URLSearchParams(form).toString() } : body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new UsageError(`Cannot reach Keycloak at ${base}. Start it with: docker compose -f deploy/compose/docker-compose.yml up -d keycloak`);
    }
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  };
  const login = await call('POST', '/realms/master/protocol/openid-connect/token', undefined, undefined, {
    grant_type: 'password',
    client_id: 'admin-cli',
    username: 'admin',
    password: adminPassword(env),
  });
  if (login.status !== 200) throw new UsageError('Keycloak refused the admin password. Check KEYCLOAK_ADMIN_PASSWORD matches the one Keycloak first started with.');
  const token = login.body.access_token;
  const realm = `/admin/realms/${REALM}`;
  const instance = `${realm}/identity-provider/instances/${encodeURIComponent(request.alias)}`;
  const existing = await call('GET', instance, token);

  if (request.action === 'remove') {
    if (existing.status === 404) return [`There is no identity provider ${request.alias} in the ${REALM} realm; nothing to remove.`];
    const removed = await call('DELETE', instance, token);
    if (removed.status !== 204) throw new UsageError(`Keycloak did not remove ${request.alias} (HTTP ${removed.status}).`);
    return [`Removed the identity provider ${request.alias} from the ${REALM} realm. People who signed in through it keep their Keycloak accounts until you delete them.`];
  }

  const fromUrl = request.type === 'oidc' ? `${request.issuer}/.well-known/openid-configuration` : request.metadataUrl;
  const imported = await call('POST', `${realm}/identity-provider/import-config`, token, { providerId: request.type, fromUrl });
  if (imported.status !== 200) {
    throw new UsageError(`Keycloak could not read ${fromUrl} (HTTP ${imported.status}). Check the address is right and that Keycloak can reach it.`);
  }
  const rep = identityProvider(request, imported.body);
  const saved = existing.status === 200 ? await call('PUT', instance, token, { ...existing.body, ...rep, config: { ...existing.body.config, ...rep.config } }) : await call('POST', `${realm}/identity-provider/instances`, token, rep);
  if (![201, 204].includes(saved.status)) throw new UsageError(`Keycloak did not save ${request.alias} (HTTP ${saved.status}): ${JSON.stringify(saved.body)}`);

  const mappers = (await call('GET', `${instance}/mappers`, token)).body ?? [];
  const old = mappers.find((m) => m.name === ROLE_MAPPER);
  if (old) await call('DELETE', `${instance}/mappers/${old.id}`, token);
  if (request.role) {
    const mapped = await call('POST', `${instance}/mappers`, token, roleMapper(request.alias, request.role));
    if (mapped.status !== 201) throw new UsageError(`Keycloak did not add the ${request.role} role mapper (HTTP ${mapped.status}).`);
  }

  const kind = request.type === 'oidc' ? 'OpenID Connect' : 'SAML 2.0';
  return [
    `${existing.status === 200 ? 'Updated' : 'Added'} the ${kind} identity provider ${request.alias} ("${request.name}") in the ${REALM} realm.`,
    request.type === 'oidc'
      ? `Register this redirect URI with your provider: ${base}/realms/${REALM}/broker/${request.alias}/endpoint`
      : `Give your provider Keycloak's service provider metadata: ${base}/realms/${REALM}/broker/${request.alias}/endpoint/descriptor`,
    request.role
      ? `Everyone who signs in through it gets the ${request.role} role on first sign-in; projects and groups can give more.`
      : 'People who sign in through it have no Chainwright role until an admin gives them one (or run this again with --role).',
    `To offer it on the studio's sign-in page, set CW_STUDIO_SIGN_IN_PROVIDERS=${request.alias}=${request.name}`,
  ];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    for (const line of await run(parseArgs(process.argv.slice(2)))) console.log(line);
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : err);
    process.exit(1);
  }
}
