# 0067: A project can give a signed-in person a role of its own, by Keycloak username

- Status: Accepted
- Date: 2026-12-31

## Context

A signed-in person's role comes from the Keycloak client roles of `chainwright-api` and covers every project
(ADR 0026). Teams share one Chainwright: a tester may write flows for one product and only look at another's results.
API tokens can already be limited to a project; people cannot. Build plan 23.2a makes a person's role differ per
project, enforced by the API; 23.2b shows it in the studio.

## Decision

- **Project roles live in Chainwright's database**, in `project_roles` (project, username, role, who gave it, when),
  managed through `PUT` and `DELETE /v1/projects/:projectId/people/:username` and listed with `GET`. Keycloak keeps
  deciding who may sign in and their role everywhere else.
- **Keyed by Keycloak username** (`preferred_username`, lowercase), not the `sub` id: admins know usernames, and can
  give a role before the person has ever signed in. Keycloak does not let people change their username by default.
- **A project role replaces the Keycloak role inside that project, higher or lower.** A Keycloak Viewer can be an
  Author in one project; a Keycloak Runner can be only a Viewer in another. Without a project role, the Keycloak role
  applies.
- **The guard applies it.** For a signed-in person, the global guard finds the project a request is about (the
  route's `:projectId`, or the run's project on `/v1/runs/:runId` routes), reads their role there, and checks the
  route's action against that. Routes outside any project (creating projects, tokens) use the Keycloak role.
- **No escalation:** giving or changing a role needs `people.manage` (Admin) in the project; nobody gives a role above
  their own there or changes or removes someone whose role there is above theirs. Each change is audited as
  `project_role.set` or `project_role.remove`, with the previous role.
- **`GET /v1/me?project=`** answers with the caller's role and actions inside that project, so the studio can hide
  exactly what the API would refuse there.
- **API tokens are unchanged:** they keep the role and project they were made with.

## As built (23.2b): the studio

- Every page inside a project asks `GET /v1/me?project=`, so its actions, and the role next to the person's name, are
  the ones for that project. A project the API does not show them falls back to their usual role, so the page can say
  it was not found.
- Project settings have a **People** section: the list for everyone, and for Admins of the project a form offering only
  roles up to their own, and a Remove button per person.

## Consequences

- Every request a signed-in person makes inside a project reads one more row; the lookup is by primary key.
- A person still needs a Keycloak role to sign in at all, and that role applies in every project that gives them none,
  so a Viewer everywhere sees every project. Keeping someone out of a project entirely is not possible yet; groups and
  SCIM (23.3) are where that belongs.
- A username that Keycloak does not have can be given a role; it does nothing until such a person signs in. Renaming a
  person in Keycloak (where allowed) leaves their project roles under the old name.
- Deleting a project removes its roles.

## Alternatives considered

- **Keycloak client roles per project** (for example `payments:author`): every project would need roles made in
  Keycloak, by someone with Keycloak admin rights, and the API would have to understand role names; project admins
  could not manage their own people.
- **Keying by `sub`:** stable through renames, but admins do not know it, and a role could only be given after the
  person's first sign-in.
- **Project roles that can only raise the Keycloak role:** simpler, but a team could not keep a broadly trusted person
  to read-only in a sensitive project.
