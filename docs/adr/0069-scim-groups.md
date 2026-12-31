# 0069: Projects give directory groups roles, kept in step through SCIM

- Status: Accepted
- Date: 2026-12-31

## Context

ADR 0068 lets an organisation's directory keep Chainwright's people in step through SCIM, and ADR 0067 lets a project
give a person a role of their own. Organisations manage access by group: someone joins "Payments testers" in Entra ID
or Okta and should get what that group gets, and lose it when they leave. Build plan 23.3b adds SCIM Groups and roles
for groups in projects.

## Decision

- **The API serves SCIM 2.0 Groups at `/v1/scim/v2/Groups`** beside Users, with the same token and error shape:
  `GET` (filters `displayName eq` and `externalId eq`, paging, `excludedAttributes=members`), `POST`, `GET`, `PUT`,
  `PATCH` and `DELETE` by id. `ResourceTypes` and `Schemas` list both.
- **Groups are stored in `groups`** (SCIM id, `displayName` unique without regard to case, `externalId`) and their
  members in `group_members`, by the person's SCIM id. Only people created through `/Users` can be members; others are
  a 400 `invalidValue`, so a group never holds someone the directory did not send.
- **PATCH as directories send it:** `add` and `replace` on `members` (add some, or replace the list), `remove` with
  `members[value eq "<id>"]` (Entra ID), with `members` and a value (Okta), or with `members` alone (everyone), and
  `replace` of `displayName` with or without a path. PATCH answers 204; `GET` shows the result.
- **Projects give groups roles** in `project_group_roles`, through `PUT` and `DELETE
  /v1/projects/:projectId/groups/:group` (`:group` is the SCIM id or the name) and listed with `GET`. `GET
  /v1/groups` lists the directory's groups. The same rules as for people apply: `people.manage` (Admin) in the
  project, nobody gives a role above their own there or changes a group whose role is above theirs, audited as
  `project_group_role.set` and `project_group_role.remove`.
- **Which role applies inside a project:** a person's own role there (ADR 0067) first; otherwise the highest role the
  project gives any of their groups, which replaces their Keycloak role there, higher or lower; otherwise their
  Keycloak role. Only active people who have not been removed count as members. A refusal through a group names it:
  `your role in this project is runner, from your group Runners`.
- **Removing a person through SCIM takes them out of their groups.** Deleting a group deletes its memberships and the
  roles projects gave it.
- **Audited** as `group.create`, `group.update` (with members added and removed, and a previous name) and
  `group.remove`, with the actor `scim`.

## Consequences

- Access follows the directory: joining a group gives its roles on the next request, and leaving takes them away,
  without anyone changing Chainwright.
- Group roles keep working if SCIM is later turned off, until someone removes them; the memberships simply stop
  changing.
- Each request a signed-in person makes inside a project reads their project role and, without one, their group
  roles: one more indexed query.
- The studio does not show group roles yet; admins use the API.
