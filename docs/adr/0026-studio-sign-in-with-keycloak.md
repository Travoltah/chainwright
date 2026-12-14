# 0026: Studio sign-in with Keycloak, roles enforced by the API

- Status: Accepted
- Date: 2026-11-28

## Context

The web studio (M4) needs people to sign in with the company identity provider, and what they can do must follow
the security model's roles: Owner, Admin, Author, Runner and Viewer. The API already enforces those roles for API
tokens (ADR 0016). Keycloak is in the Compose stack for single sign-on. The studio must talk only to the API, and the
API stays the one place where permissions are decided.

## Decision

1. **The API accepts Keycloak access tokens** next to API tokens when `CW_OIDC_ISSUER` is set. It verifies the
   signature against the realm's published keys (`CW_OIDC_JWKS_URL`, by default Keycloak's path under the issuer),
   the issuer, the audience (`CW_OIDC_AUDIENCE`, default `chainwright-api`) and the expiry. A bearer value that
   looks like a JWT goes this way; one starting `cwt_` is an API token.
2. **Roles are client roles of `chainwright-api`** in Keycloak, named like Chainwright roles. The highest one
   counts. A signed-in person with none gets 403 `no_role`, with a message saying where an admin grants one. Realm
   roles and other clients' roles are ignored. In this slice a person's role covers every project.
3. **One table of actions.** `auth/permissions.ts` lists each action that needs more than Viewer (for example
   `environments.write` needs Admin). Routes declare their action, and `GET /v1/me` returns the same table as
   `can`, so the studio hides exactly what the API would refuse. The API still checks every request.
4. **The studio signs in on its server** (Next.js), with the authorization code flow and PKCE as a public client
   (`chainwright-studio`, no secret). Tokens stay on the server side: they are kept in an encrypted, httpOnly,
   SameSite=Lax cookie (JWE with a key from `CW_STUDIO_SESSION_SECRET`), and the studio server calls the API with
   the access token. An expired access token is renewed with the refresh token. Signing out ends the Keycloak
   session from the server, so there is no extra confirmation page.
5. **Compose** imports a `chainwright` realm (clients and roles, no users) on Keycloak's first start, and sets
   Keycloak's hostname to `http://localhost:8080` with dynamic back-channel URLs, so tokens name the same issuer
   whether they were requested by the browser or by the studio server through `keycloak:8080`. Local test users
   come from `npm run keycloak:dev-users`, which prints random passwords once; no password is in the repository.

## Consequences

- People sign in once and get exactly the access their Keycloak role gives; the API refuses anything above it,
  whatever the studio shows.
- API tokens and the bootstrap token keep working for CI and scripts.
- Roles per project are not yet possible for signed-in people (they are for API tokens). That needs a mapping such
  as Keycloak groups per project, recorded under Found along the way.
- The session cookie holds two Keycloak tokens, encrypted, about 3 KB: within cookie limits, but a realm that adds
  many claims to tokens could exceed them.
- Keycloak 25's admin settings are `KEYCLOAK_ADMIN` and `KEYCLOAK_ADMIN_PASSWORD`; Compose used Keycloak 26's names,
  so no admin user was created before this slice. Fixed here. (Slice 7.3 moved to Keycloak 26.8, which uses
  `KC_BOOTSTRAP_ADMIN_USERNAME` and `KC_BOOTSTRAP_ADMIN_PASSWORD`.)

## Alternatives considered

- **Tokens in the browser (a single-page app with keycloak-js):** simpler, but tokens become readable by page
  scripts; keeping them on the studio server limits what a script injection could take.
- **Auth.js (next-auth):** less code, but another framework between Next.js and Keycloak whose releases follow
  Next.js closely; the flow here is about 150 lines over `jose`.
- **A role table in the studio:** duplicates the API's rules and drifts; `GET /v1/me` keeps one source.
- **Realm roles named cw-admin and so on:** client roles keep Chainwright's roles separate from other applications
  in the same realm.
