import { Controller, Get } from '@nestjs/common';
import type { Role } from '../db/types.js';
import { allowedActions, type Action } from './permissions.js';
import { CurrentPrincipal, type Principal } from './principal.js';

/** Who the caller is and what they may do: the studio shows or hides actions from this (ADR 0026). */
export interface MeBody {
  kind: Principal['kind'];
  actor: string;
  name: string | null;
  role: Role;
  /** Null means every project. */
  projectId: string | null;
  /** Each action, and whether this caller may take it. */
  can: Record<Action, boolean>;
}

@Controller('me')
export class MeController {
  @Get()
  me(@CurrentPrincipal() principal: Principal): MeBody {
    return {
      kind: principal.kind,
      actor: principal.actor,
      name: principal.name ?? null,
      role: principal.role,
      projectId: principal.projectId,
      can: allowedActions(principal.role),
    };
  }
}
