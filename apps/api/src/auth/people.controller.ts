import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Put } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import type { Db } from '../db/database.js';
import { ROLES, type ProjectRole, type Role } from '../db/types.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { findProject } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { RequireAction } from './permissions.js';
import { CurrentPrincipal, type Principal } from './principal.js';
import { checkUsername } from './project-roles.js';
import { roleAtLeast } from './tokens.js';

export const SetPersonRoleBody = z.strictObject({ role: z.enum(ROLES).describe("The person's role inside this project, in place of their Keycloak role") });
export type SetPersonRoleBody = z.infer<typeof SetPersonRoleBody>;

export interface PersonView {
  username: string;
  role: Role;
  grantedBy: string;
  grantedAt: string;
}

const view = (row: ProjectRole): PersonView => ({ username: row.username, role: row.role, grantedBy: row.granted_by, grantedAt: row.granted_at.toISOString() });

/**
 * /v1/projects/:projectId/people (build plan 23.2a, ADR 0067): the people a project gives a role of their own. Nobody
 * gives a role above their own in the project, or changes someone whose role there is above theirs.
 */
@Controller('projects/:projectId/people')
export class PeopleController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<{ people: PersonView[] }> {
    const project = await findProject(this.db, ref, principal);
    const rows = await this.db.selectFrom('project_roles').selectAll().where('project_id', '=', project.id).orderBy('username').execute();
    return { people: rows.map(view) };
  }

  @Put(':username')
  @RequireAction('people.manage')
  async set(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('username') rawUsername: string,
    @Body(new ZodPipe(SetPersonRoleBody)) body: SetPersonRoleBody,
  ): Promise<PersonView> {
    const project = await findProject(this.db, ref, principal);
    const username = checkUsername(rawUsername);
    if (!roleAtLeast(principal.role, body.role)) {
      throw new ApiError(403, 'forbidden', `You cannot give the ${body.role} role in this project, because your own role here is ${principal.role}.`);
    }
    return this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('project_roles').select('role').where('project_id', '=', project.id).where('username', '=', username).forUpdate().executeTakeFirst();
      if (before && !roleAtLeast(principal.role, before.role)) throw aboveYou(username, before.role, principal.role);
      const row = await trx
        .insertInto('project_roles')
        .values({ project_id: project.id, username, role: body.role, granted_by: principal.actor })
        .onConflict((oc) => oc.columns(['project_id', 'username']).doUpdateSet({ role: body.role, granted_by: principal.actor, granted_at: sql<Date>`now()` }))
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'project_role.set',
        targetType: 'project',
        targetId: project.id,
        details: { username, role: body.role, previous: before?.role ?? null },
      });
      return view(row);
    });
  }

  @Delete(':username')
  @RequireAction('people.manage')
  @HttpCode(204)
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('username') rawUsername: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const username = checkUsername(rawUsername);
    await this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('project_roles').select('role').where('project_id', '=', project.id).where('username', '=', username).forUpdate().executeTakeFirst();
      // Removing a role nobody has is harmless, like revoking a token twice.
      if (!before) return;
      if (!roleAtLeast(principal.role, before.role)) throw aboveYou(username, before.role, principal.role);
      await trx.deleteFrom('project_roles').where('project_id', '=', project.id).where('username', '=', username).execute();
      await writeAudit(trx, principal, { action: 'project_role.remove', targetType: 'project', targetId: project.id, details: { username, previous: before.role } });
    });
  }
}

function aboveYou(username: string, theirs: Role, yours: Role): ApiError {
  return new ApiError(403, 'forbidden', `${username} has the ${theirs} role in this project, above your ${yours} role, so only someone with the ${theirs} role or higher can change it.`);
}
