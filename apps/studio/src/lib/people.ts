/**
 * People a project gives a role of their own (build plan 23.2b, ADR 0067): what the settings page shows and sends.
 * The API decides who may change what; this only words it.
 */
import { ROLES, roleName, type Role } from './access.ts';
import { noErrors, type FormErrors } from './forms.ts';

export interface PersonView {
  username: string;
  role: Role;
  grantedBy: string;
  grantedAt: string;
}

/** The roles a person may give: their own and below, lowest first. */
export function rolesUpTo(own: Role): Role[] {
  return ROLES.slice(0, ROLES.indexOf(own) + 1);
}

/** What each role may do, for the role picker. */
export const ROLE_HINTS: Record<Role, string> = {
  viewer: 'reads tests, runs and results',
  runner: 'also starts and cancels runs',
  author: 'also writes tests and data sets',
  admin: 'also changes environments, schedules, settings and people',
  owner: 'also deletes the project',
};

/** The form's values, checked before they go to the API. */
export function personBody(username: string, role: string): { username: string; role: Role } | { errors: FormErrors } {
  const errors = noErrors();
  const name = username.trim().toLowerCase();
  if (name === '') errors.fields['username'] = 'Enter the person\'s username, as Keycloak shows it.';
  else if (!/^[a-z0-9][a-z0-9._@+-]{0,254}$/.test(name)) errors.fields['username'] = `"${username.trim()}" is not a Keycloak username: use letters, digits, dots, dashes, underscores, @ and +.`;
  if (!(ROLES as readonly string[]).includes(role)) errors.fields['role'] = 'Choose a role.';
  return Object.keys(errors.fields).length > 0 ? { errors } : { username: name, role: role as Role };
}

/** The API's refusal, next to the field it is about. */
export function personErrors(status: number, body: unknown): FormErrors {
  const message = (body as { error?: { message?: string } }).error?.message ?? `The API answered ${status}. Try again.`;
  const errors = noErrors();
  if (status === 400 && /username/i.test(message)) errors.fields['username'] = message;
  else if (status === 403 && /cannot give the/.test(message)) errors.fields['role'] = message;
  else errors.general.push(message);
  return errors;
}

/** The line shown after a change. */
export function personNotice(event: string | undefined, username: string | undefined, role: string | undefined): string | null {
  if (!username) return null;
  if (event === 'given' && role && (ROLES as readonly string[]).includes(role)) return `${username} now has the ${roleName(role as Role)} role in this project.`;
  if (event === 'removed') return `${username} has their usual role in this project again.`;
  return null;
}
