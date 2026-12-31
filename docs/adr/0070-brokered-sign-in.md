# 0070: People sign in with their organisation's account, brokered by Keycloak

- Status: Accepted
- Date: 2026-12-31

## Context

The studio signs people in through Keycloak (ADR 0026). Organisations already have an identity provider (Entra ID,
Okta, Google Workspace, ADFS, another Keycloak) and do not want a second password for Chainwright. ADR 0068 and 0069
keep people and groups in step through SCIM; this slice (build plan 23.3c) lets the same people sign in with the
account they already have.

## Decision

- **Keycloak brokers the organisation's provider.** Chainwright keeps one issuer (the chainwright realm), so the API,
  the studio, roles from client roles (ADR 0026), project roles (ADR 0067) and SCIM (ADR 0068) are unchanged.
  Keycloak passes the sign-in to the provider, over OpenID Connect or SAML 2.0, and issues its own tokens.
- **Added with a script, `scripts/keycloak-identity-provider.mjs`** (`npm run keycloak:identity-provider`), through
  Keycloak's admin API, rather than hand-made realm JSON: it reads the provider's discovery document (OIDC) or
  metadata (SAML) with Keycloak's own import, so endpoints and keys come from the provider. Running it again updates
  the provider; `--remove` takes it away. It prints the redirect URI (or service provider metadata) to register with
  the provider.
- **The client secret comes from the environment** (`CW_IDP_CLIENT_SECRET`, or the variable `--client-secret-env`
  names), never the command line, so it stays out of shell history and process lists.
- **OIDC settings:** client secret sent in the body, PKCE (S256), signatures checked against the provider's key set,
  scopes `openid profile email`, email trusted. Keycloak's first-broker-login flow creates the person's Keycloak
  account on first sign-in, with the provider's username, so project roles and SCIM match them by that username.
- **`--role` gives everyone from the provider a Chainwright role** on first sign-in (a hardcoded client-role mapper on
  `chainwright-api`). Without it they sign in with no role and the API says an admin must give them one. Projects and
  groups give more, as before.
- **The studio offers it by name.** `CW_STUDIO_SIGN_IN_PROVIDERS` (`alias=Name`, comma-separated; Helm:
  `studio.signInProviders`) puts "Sign in with <Name>" on the sign-in page. The button sends Keycloak `kc_idp_hint`,
  so people go straight to their organisation's page without seeing Keycloak's. "Sign in with a Chainwright account"
  stays for local accounts. A provider the studio does not offer is refused in plain words.
- **Tested against a second Keycloak realm standing in for the organisation.** In CI the e2e test creates that realm,
  adds it with the script exactly as an admin would, and signs a person in to the studio through it.

## Consequences

- An organisation's people use their own account. Turning someone off in the provider stops new sign-ins; SCIM
  (ADR 0068) also refuses their current sessions.
- SAML providers differ in which attributes they send. Keycloak asks on first sign-in for anything missing (name,
  email); mapping more attributes is done in the Keycloak admin console.
- If a local Keycloak account already has the same email, Keycloak asks the person to link the two on first sign-in.
- CI checks OIDC; SAML relies on Keycloak's own import and the same script path.
