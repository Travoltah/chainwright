/**
 * SCIM 2.0 Users (RFC 7643, RFC 7644) for build plan 23.3a and ADR 0068: reading what a directory sends, and the
 * resource Chainwright answers with. Directories send much more than this; anything not listed here is ignored.
 */
import type { Person } from '../db/types.js';
import { ApiError } from '../errors.js';
import { checkUsername } from '../auth/project-roles.js';

export const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

/** The person fields Chainwright keeps; `undefined` leaves a field as it is. */
export interface PersonFields {
  userName?: string;
  externalId?: string | null;
  displayName?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  email?: string | null;
  active?: boolean;
}

export interface ScimUser {
  schemas: string[];
  id: string;
  externalId?: string;
  userName: string;
  displayName?: string;
  name?: { givenName?: string; familyName?: string };
  emails?: { value: string; type: 'work'; primary: true }[];
  active: boolean;
  meta: { resourceType: 'User'; created: string; lastModified: string; location: string };
}

/** A SCIM error (400 unless said otherwise) carrying the scimType the RFC names. */
export function scimError(status: number, scimType: string | undefined, message: string): ApiError {
  return new ApiError(status, status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'invalid_request', message, scimType ? { scimType } : undefined);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function text(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw scimError(400, 'invalidValue', `${field} must be a string.`);
  return value.slice(0, 1000);
}

/** Entra ID sends "True" and "False" as strings; take those too. */
function bool(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  throw scimError(400, 'invalidValue', `${field} must be true or false.`);
}

function userName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw scimError(400, 'invalidValue', 'userName is required: the username the person signs in to Keycloak with.');
  try {
    return checkUsername(value);
  } catch (err) {
    throw err instanceof ApiError ? scimError(400, 'invalidValue', err.message) : err;
  }
}

/** The work (or primary, or first) address of a SCIM emails list. */
function email(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw scimError(400, 'invalidValue', 'emails must be a list of { value } objects.');
  const items = value.filter(isRecord);
  const pick = items.find((e) => e['primary'] === true || e['primary'] === 'True') ?? items.find((e) => e['type'] === 'work') ?? items[0];
  return pick ? text(pick['value'], 'emails.value') : null;
}

/** A whole User, as POST and PUT send it. Missing optional attributes are cleared, as SCIM's replace says. */
export function readUser(body: unknown): Required<PersonFields> {
  if (!isRecord(body)) throw scimError(400, 'invalidSyntax', 'The body must be a SCIM User: a JSON object with at least userName.');
  const name = isRecord(body['name']) ? body['name'] : {};
  return {
    userName: userName(body['userName']),
    externalId: text(body['externalId'], 'externalId'),
    displayName: text(body['displayName'], 'displayName'),
    givenName: text(name['givenName'], 'name.givenName'),
    familyName: text(name['familyName'], 'name.familyName'),
    email: email(body['emails']),
    active: body['active'] === undefined ? true : bool(body['active'], 'active'),
  };
}

/** Sets one attribute by its SCIM path; `remove` passes undefined. Unknown paths are ignored, as directories send many. */
function applyPath(out: PersonFields, path: string, value: unknown): void {
  const p = path.trim();
  const lower = p.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, '');
  if (lower === 'active') out.active = value === undefined ? false : bool(value, 'active');
  else if (lower === 'username') {
    if (value === undefined) throw scimError(400, 'mutability', 'userName cannot be removed.');
    out.userName = userName(value);
  } else if (lower === 'externalid') out.externalId = text(value, 'externalId');
  else if (lower === 'displayname') out.displayName = text(value, 'displayName');
  else if (lower === 'name.givenname') out.givenName = text(value, 'name.givenName');
  else if (lower === 'name.familyname') out.familyName = text(value, 'name.familyName');
  else if (lower === 'name') {
    const name = isRecord(value) ? value : {};
    out.givenName = text(name['givenName'], 'name.givenName');
    out.familyName = text(name['familyName'], 'name.familyName');
  } else if (lower === 'emails') out.email = email(value);
  // emails[type eq "work"].value, as Entra ID sends it.
  else if (/^emails\[.*\]\.value$/.test(lower)) out.email = text(value, 'emails.value');
}

/** The changes in a SCIM PatchOp body. */
export function readPatch(body: unknown): PersonFields {
  if (!isRecord(body) || !Array.isArray(body['Operations'])) {
    throw scimError(400, 'invalidSyntax', `The body must be a SCIM PatchOp: { "schemas": ["${PATCH_SCHEMA}"], "Operations": [...] }.`);
  }
  const out: PersonFields = {};
  for (const op of body['Operations'] as unknown[]) {
    if (!isRecord(op) || typeof op['op'] !== 'string') throw scimError(400, 'invalidSyntax', 'Each operation needs "op": add, replace or remove.');
    const kind = op['op'].toLowerCase();
    const path = typeof op['path'] === 'string' ? op['path'] : undefined;
    if (kind === 'remove') {
      if (!path) throw scimError(400, 'noTarget', 'A remove operation needs a path.');
      applyPath(out, path, undefined);
    } else if (kind === 'add' || kind === 'replace') {
      if (path) applyPath(out, path, op['value']);
      else if (isRecord(op['value'])) for (const [key, value] of Object.entries(op['value'])) applyPath(out, key, value);
      else throw scimError(400, 'invalidValue', `An ${kind} operation without a path needs an object of attributes as its value.`);
    } else {
      throw scimError(400, 'invalidSyntax', `"${op['op']}" is not a SCIM operation; use add, replace or remove.`);
    }
  }
  return out;
}

/** The one filter directories use to look a person up: `userName eq "x"` or `externalId eq "x"`. */
export function readFilter(filter: string | undefined): { userName: string } | { externalId: string } | undefined {
  if (filter === undefined || filter.trim() === '') return undefined;
  const match = /^\s*(userName|externalId)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match) throw scimError(400, 'invalidFilter', `Chainwright understands only the filters userName eq "..." and externalId eq "...", not: ${filter}`);
  const value = (match[2] ?? '').replace(/\\(.)/g, '$1');
  return match[1]?.toLowerCase() === 'username' ? { userName: value.toLowerCase() } : { externalId: value };
}

export function toScimUser(row: Person, base: string): ScimUser {
  const name = { ...(row.given_name ? { givenName: row.given_name } : {}), ...(row.family_name ? { familyName: row.family_name } : {}) };
  return {
    schemas: [USER_SCHEMA],
    id: row.id,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    userName: row.user_name,
    ...(row.display_name ? { displayName: row.display_name } : {}),
    ...(Object.keys(name).length ? { name } : {}),
    ...(row.email ? { emails: [{ value: row.email, type: 'work' as const, primary: true as const }] } : {}),
    active: row.active,
    meta: { resourceType: 'User', created: row.created_at.toISOString(), lastModified: row.updated_at.toISOString(), location: `${base}/Users/${row.id}` },
  };
}
