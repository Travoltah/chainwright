# 0068: An organisation's directory keeps Chainwright's people in step through SCIM

- Status: Accepted
- Date: 2026-12-31

## Context

People sign in through Keycloak (ADR 0026) and get roles per project (ADR 0067). Organisations keep their people in a
directory such as Microsoft Entra ID or Okta, and expect someone who leaves to lose access everywhere at once.
Keycloak sessions and tokens outlive a change in the directory, and a Keycloak account can stay behind when the
directory removes the person. SCIM 2.0 (RFC 7643, RFC 7644) is how those directories push people to an application.
Build plan 23.3a adds SCIM Users; 23.3b adds groups; 23.3c brokers the directory's own sign-in through Keycloak.

## Decision

- **The API serves SCIM 2.0 Users at `/v1/scim/v2`**: `GET`, `POST` `/Users`, `GET`, `PUT`, `PATCH`, `DELETE`
  `/Users/:id`, and the discovery routes `ServiceProviderConfig`, `ResourceTypes` and `Schemas`. Bodies are
  `application/scim+json` (plain JSON is accepted too), and so are answers. Errors use SCIM's error shape
  (`schemas`, `status`, `detail`, `scimType`), with the same plain-words message the rest of the API gives.
- **One token of its own, `CW_SCIM_TOKEN`** (at least 32 characters). SCIM routes accept only it, and it works
  nowhere else, so a leaked directory token cannot run tests or read results, and an Owner token cannot rewrite
  people. Without it set, SCIM answers 404 and says how to turn it on.
- **People are stored in `people`**, keyed by a uuid that is the SCIM `id`. `userName` is the Keycloak username,
  lowercase, matched without regard to case, as in ADR 0067. Chainwright keeps `externalId`, `displayName`,
  `name.givenName`, `name.familyName`, one email address (the primary or work one) and `active`; anything else a
  directory sends is ignored rather than refused, because directories send many attributes.
- **The directory can only take access away.** For each request from a signed-in person, the guard looks the
  username up in `people`. Turned off (`active: false`) or removed: 403 `account_disabled`, whatever Keycloak says,
  even with a token signed before the change. Active, or not in `people` at all: Keycloak's role and the project's
  role apply as before. So SCIM can be turned on for an existing installation without locking anyone out, and roles
  still come from Keycloak and projects (groups are 23.3b).
- **Only while SCIM is on.** With `CW_SCIM_TOKEN` unset, the guard does not look people up: installations without a
  directory pay nothing, and an organisation that stops using SCIM hands the decision back to Keycloak rather than
  leaving people refused by a directory that no longer updates Chainwright.
- **Removing keeps a row.** `DELETE` marks the person removed rather than deleting the row, so they stay refused even
  though their Keycloak account may still exist. SCIM then answers 404 for them and no longer lists them. Creating
  the same `userName` again replaces that row with a new person and a new `id`, and gives access back.
- **Filters:** `userName eq "..."` and `externalId eq "..."`, which is what Entra ID and Okta use to look people up;
  anything else is a 400 `invalidFilter`. Paging with `startIndex` and `count` (at most 200). No sorting, ETags or
  bulk, as `ServiceProviderConfig` says.
- **PATCH as directories send it:** `add`, `replace` and `remove`, with a path (`active`, `userName`, `displayName`,
  `externalId`, `name.givenName`, `name.familyName`, `emails`, `emails[type eq "work"].value`) or without one (an
  object of attributes). `active` may be a boolean or the strings `"True"` and `"False"`, as Entra ID sends.
- **Audited** as `person.create`, `person.update` (with the attributes that changed) and `person.remove`, with the
  actor `scim`.
- **Not in the OpenAPI document.** SCIM describes itself through its own discovery routes and its token is not the
  API's bearer token; `openapi.test.ts` leaves `/v1/scim/` routes out.

## Consequences

- An organisation turns someone off in its directory and their next request to Chainwright is refused, without
  waiting for Keycloak sessions to end. The studio's pages, which call the API, show the refusal.
- Keycloak still decides who can sign in. Keeping Keycloak's own users in step with the directory is the directory's
  sign-in, brokered by Keycloak (23.3c), not SCIM.
- While SCIM is on, a guard lookup per signed-in request: one indexed read by a unique column. API tokens skip it.
- Groups, and roles given to groups, are not part of this slice (23.3b).
