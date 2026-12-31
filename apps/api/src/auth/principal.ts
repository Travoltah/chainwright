import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { Role } from '../db/types.js';
import { roleAtLeast } from './tokens.js';

/**
 * Who is calling: a stored API token, the bootstrap token from CW_BOOTSTRAP_TOKEN, a person signed in through Keycloak,
 * or the organisation's directory with CW_SCIM_TOKEN (on SCIM routes only).
 */
export interface Principal {
  kind: 'token' | 'bootstrap' | 'user' | 'scim';
  /** Token id, `bootstrap`, `scim`, or the user's subject id. */
  id: string;
  role: Role;
  /** Null means every project. */
  projectId: string | null;
  /** How the audit log names this caller, for example `token:6f1c…`, `bootstrap` or `user:alice`. */
  actor: string;
  /** A signed-in person's display name. */
  name?: string;
  /** A signed-in person's Keycloak username, lowercase; project roles are given to it (ADR 0067). */
  username?: string;
  /**
   * For a signed-in person: whether `role` is their Keycloak role, the one the request's project gives them, or the one
   * it gives a directory group they are in (ADR 0069).
   */
  roleFrom?: 'account' | 'project' | 'group';
  /** With roleFrom `group`: the group's name. */
  roleGroup?: string;
}

export interface AuthenticatedRequest extends Request {
  principal?: Principal;
}

export const PUBLIC_ROUTE = 'cw:public';
export const SCIM_ROUTE = 'cw:scim';
export const REQUIRED_ROLE = 'cw:required-role';

/** Marks a route that needs no token, such as `/health`. */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(PUBLIC_ROUTE, true);

/** Marks a SCIM route: only CW_SCIM_TOKEN is accepted there, and it is accepted nowhere else (ADR 0068). */
export const ScimRoute = (): MethodDecorator & ClassDecorator => SetMetadata(SCIM_ROUTE, true);

/** The lowest role that may call the route. Routes without it need any valid token (Viewer). */
export const RequireRole = (role: Role): MethodDecorator & ClassDecorator => SetMetadata(REQUIRED_ROLE, role);

/** Injects the authenticated {@link Principal} into a handler parameter. */
export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<AuthenticatedRequest>().principal;
  if (!principal) throw new Error('CurrentPrincipal used on a route without authentication');
  return principal;
});

/** True when the principal may act on the given project. */
export function canAccessProject(principal: Principal, projectId: string): boolean {
  return principal.projectId === null || principal.projectId === projectId;
}

/** True when the principal may hand out a token with this role and project scope. */
export function canGrant(principal: Principal, role: Role, projectId: string | null): boolean {
  if (!roleAtLeast(principal.role, role)) return false;
  if (principal.projectId === null) return true;
  return projectId === principal.projectId;
}
