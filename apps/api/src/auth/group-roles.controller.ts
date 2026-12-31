import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Put } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import type { Db } from '../db/database.js';
import { ROLES, type Role } from '../db/types.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { findProject, UUID } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { RequireAction } from './permissions.js';
import { CurrentPrincipal, type Principal } from './principal.js';
import { roleAtLeast } from './tokens.js';

export const SetGroupRoleBody = z.strictObject({ role: z.enum(ROLES).describe("The role everyone in the group has inside this project, in place of their Keycloak role") });
export type SetGroupRoleBody = z.infer<typeof SetGroupRoleBody>;

export interface DirectoryGroupView {
  id: string;
  displayName: string;
  members: number;
}

export interface GroupRoleView {
  group: { id: string; displayName: string };
  role: Role;
  members: number;
  grantedBy: string;
  grantedAt: string;
}

/** Members who have not been removed, per group. */
const memberCount = (db: Db) =>
  db
    .selectFrom('group_members as m')
    .innerJoin('people as p', 'p.id', 'm.person_id')
    .select(['m.group_id', (eb) => eb.fn.countAll<string>().as('members')])
    .where('p.removed_at', 'is', null)
    .groupBy('m.group_id')
    .as('c');

/** A group by its SCIM id or its name (without regard to case), or a 404 that says where groups come from. */
async function findGroup(db: Db, ref: string): Promise<{ id: string; display_name: string } | undefined> {
  return db
    .selectFrom('groups')
    .select(['id', 'display_name'])
    .where((eb) => (UUID.test(ref) ? eb.or([eb('id', '=', ref), eb(sql<string>`lower(display_name)`, '=', ref.toLowerCase())]) : eb(sql<string>`lower(display_name)`, '=', ref.toLowerCase())))
    .executeTakeFirst();
}

function noGroup(ref: string): ApiError {
  return new ApiError(404, 'not_found', `There is no group "${ref}" from your directory. Groups come from your directory through SCIM; GET /v1/groups lists them.`);
}

/** GET /v1/groups (build plan 23.3b, ADR 0069): the groups the organisation's directory sent through SCIM. */
@Controller('groups')
export class GroupsController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async list(): Promise<{ groups: DirectoryGroupView[] }> {
    const rows = await this.db
      .selectFrom('groups as g')
      .leftJoin(memberCount(this.db), 'c.group_id', 'g.id')
      .select(['g.id', 'g.display_name', 'c.members'])
      .orderBy(sql`lower(g.display_name)`)
      .execute();
    return { groups: rows.map((r) => ({ id: r.id, displayName: r.display_name, members: Number(r.members ?? 0) })) };
  }
}

/**
 * /v1/projects/:projectId/groups (build plan 23.3b, ADR 0069): the directory groups a project gives a role, so access
 * follows membership. A person's own role in the project (ADR 0067) comes first; otherwise their groups' highest role
 * here replaces their Keycloak role. Nobody gives a role above their own here, or changes a group's role above theirs.
 */
@Controller('projects/:projectId/groups')
export class GroupRolesController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<{ groups: GroupRoleView[] }> {
    const project = await findProject(this.db, ref, principal);
    const rows = await this.db
      .selectFrom('project_group_roles as r')
      .innerJoin('groups as g', 'g.id', 'r.group_id')
      .leftJoin(memberCount(this.db), 'c.group_id', 'g.id')
      .select(['g.id', 'g.display_name', 'r.role', 'r.granted_by', 'r.granted_at', 'c.members'])
      .where('r.project_id', '=', project.id)
      .orderBy(sql`lower(g.display_name)`)
      .execute();
    return {
      groups: rows.map((r) => ({
        group: { id: r.id, displayName: r.display_name },
        role: r.role,
        members: Number(r.members ?? 0),
        grantedBy: r.granted_by,
        grantedAt: r.granted_at.toISOString(),
      })),
    };
  }

  @Put(':group')
  @RequireAction('people.manage')
  async set(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('group') groupRef: string,
    @Body(new ZodPipe(SetGroupRoleBody)) body: SetGroupRoleBody,
  ): Promise<GroupRoleView> {
    const project = await findProject(this.db, ref, principal);
    const group = await findGroup(this.db, groupRef);
    if (!group) throw noGroup(groupRef);
    if (!roleAtLeast(principal.role, body.role)) {
      throw new ApiError(403, 'forbidden', `You cannot give the ${body.role} role in this project, because your own role here is ${principal.role}.`);
    }
    const row = await this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('project_group_roles').select('role').where('project_id', '=', project.id).where('group_id', '=', group.id).forUpdate().executeTakeFirst();
      if (before && !roleAtLeast(principal.role, before.role)) throw aboveYou(group.display_name, before.role, principal.role);
      const saved = await trx
        .insertInto('project_group_roles')
        .values({ project_id: project.id, group_id: group.id, role: body.role, granted_by: principal.actor })
        .onConflict((oc) => oc.columns(['project_id', 'group_id']).doUpdateSet({ role: body.role, granted_by: principal.actor, granted_at: sql<Date>`now()` }))
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'project_group_role.set',
        targetType: 'project',
        targetId: project.id,
        details: { group: group.display_name, groupId: group.id, role: body.role, previous: before?.role ?? null },
      });
      return saved;
    });
    const count = await this.db.selectFrom(memberCount(this.db)).select('members').where('group_id', '=', group.id).executeTakeFirst();
    return {
      group: { id: group.id, displayName: group.display_name },
      role: row.role,
      members: Number(count?.members ?? 0),
      grantedBy: row.granted_by,
      grantedAt: row.granted_at.toISOString(),
    };
  }

  @Delete(':group')
  @RequireAction('people.manage')
  @HttpCode(204)
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('group') groupRef: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const group = await findGroup(this.db, groupRef);
    // Removing a role no group has is harmless, like removing a person's.
    if (!group) return;
    await this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('project_group_roles').select('role').where('project_id', '=', project.id).where('group_id', '=', group.id).forUpdate().executeTakeFirst();
      if (!before) return;
      if (!roleAtLeast(principal.role, before.role)) throw aboveYou(group.display_name, before.role, principal.role);
      await trx.deleteFrom('project_group_roles').where('project_id', '=', project.id).where('group_id', '=', group.id).execute();
      await writeAudit(trx, principal, {
        action: 'project_group_role.remove',
        targetType: 'project',
        targetId: project.id,
        details: { group: group.display_name, groupId: group.id, previous: before.role },
      });
    });
  }
}

function aboveYou(group: string, theirs: Role, yours: Role): ApiError {
  return new ApiError(403, 'forbidden', `The group ${group} has the ${theirs} role in this project, above your ${yours} role, so only someone with the ${theirs} role or higher can change it.`);
}
