/**
 * What the signed-in person may do, as the API reports it in GET /v1/me. The studio hides actions the API would
 * refuse; the API still enforces every one (ADR 0026).
 */
export const ROLES = ['viewer', 'runner', 'author', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];

export interface Me {
  kind: 'token' | 'bootstrap' | 'user';
  actor: string;
  name: string | null;
  role: Role;
  projectId: string | null;
  can: Record<string, boolean>;
}

/** True only when the API said the action is allowed; unknown actions are not. */
export function can(me: Me | undefined, action: string): boolean {
  return me?.can[action] === true;
}

const ROLE_NAMES: Record<Role, string> = { viewer: 'Viewer', runner: 'Runner', author: 'Author', admin: 'Admin', owner: 'Owner' };

export function roleName(role: Role): string {
  return ROLE_NAMES[role] ?? role;
}

/** A plain sentence for an action the person cannot take, e.g. on a page they opened by link. */
export function notAllowed(me: Me, what: string): string {
  return `Your role (${roleName(me.role)}) cannot ${what}. Ask an admin for more access.`;
}
