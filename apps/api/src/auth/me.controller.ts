import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import type { Role } from '../db/types.js';
import { DATABASE } from '../injection.js';
import { findProject } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { allowedActions, type Action } from './permissions.js';
import { CurrentPrincipal, type Principal } from './principal.js';
import { inProject } from './project-roles.js';

export const MeQuery = z.strictObject({
  project: z.string().min(1).optional().describe("A project's id or slug: report the role and actions inside that project"),
});
export type MeQuery = z.infer<typeof MeQuery>;

/** Who the caller is and what they may do: the studio shows or hides actions from this (ADR 0026, ADR 0067). */
export interface MeBody {
  kind: Principal['kind'];
  actor: string;
  name: string | null;
  role: Role;
  /** Null means every project. */
  projectId: string | null;
  /** The project `role` and `can` are for, when one was asked about. */
  project: { id: string; slug: string } | null;
  /** Each action, and whether this caller may take it. */
  can: Record<Action, boolean>;
}

@Controller('me')
export class MeController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async me(@CurrentPrincipal() caller: Principal, @Query(new ZodPipe(MeQuery, 'query string')) query: MeQuery): Promise<MeBody> {
    const project = query.project !== undefined ? await findProject(this.db, query.project, caller) : null;
    const principal = project ? await inProject(this.db, caller, project.id) : caller;
    return {
      kind: principal.kind,
      actor: principal.actor,
      name: principal.name ?? null,
      role: principal.role,
      projectId: principal.projectId,
      project: project ? { id: project.id, slug: project.slug } : null,
      can: allowedActions(principal.role),
    };
  }
}
