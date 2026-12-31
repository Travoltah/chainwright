import { SetMetadata } from '@nestjs/common';
import type { Role } from '../db/types.js';
import { REQUIRED_ROLE } from './principal.js';
import { roleAtLeast } from './tokens.js';

/**
 * Every action that needs more than the Viewer role, with the lowest role that may do it (ADR 0026). Routes declare
 * their action with {@link RequireAction}, and `GET /v1/me` reports the same table, so the studio hides exactly
 * what the API would refuse.
 */
export const ACTIONS = {
  'projects.create': 'admin',
  'projects.update': 'admin',
  'projects.delete': 'owner',
  'environments.write': 'admin',
  'flows.write': 'author',
  'dataSets.write': 'author',
  'flows.author': 'author',
  'runs.start': 'runner',
  'runs.cancel': 'runner',
  'schedules.write': 'admin',
  'schedules.trigger': 'runner',
  'tokens.manage': 'admin',
  'people.manage': 'admin',
  'audit.read': 'admin',
} as const satisfies Record<string, Role>;

export type Action = keyof typeof ACTIONS;

/** Marks a route with the action it performs; the guard checks the role that action needs. */
export const RequireAction = (action: Action): MethodDecorator & ClassDecorator => SetMetadata(REQUIRED_ROLE, ACTIONS[action]);

/** Which actions a role may take. */
export function allowedActions(role: Role): Record<Action, boolean> {
  return Object.fromEntries(Object.entries(ACTIONS).map(([action, needed]) => [action, roleAtLeast(role, needed)])) as Record<Action, boolean>;
}
