/**
 * SCIM 2.0 Groups (RFC 7643, RFC 7644) for build plan 23.3b and ADR 0069: reading what a directory sends about groups
 * and their members, and the resource Chainwright answers with. Members are people, by their SCIM id.
 */
import type { Group } from '../db/types.js';
import { UUID } from '../projects/lookup.js';
import { PATCH_SCHEMA, scimError } from './users.js';

export const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';

export interface GroupFields {
  displayName?: string;
  externalId?: string | null;
}

/** Member changes in the order a PATCH gives them. */
export type MemberChange = { kind: 'set'; ids: string[] } | { kind: 'add'; ids: string[] } | { kind: 'remove'; ids: string[] } | { kind: 'removeAll' };

export interface ScimGroup {
  schemas: string[];
  id: string;
  displayName: string;
  externalId?: string;
  members?: { value: string; display: string; $ref: string }[];
  meta: { resourceType: 'Group'; created: string; lastModified: string; location: string };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function displayName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw scimError(400, 'invalidValue', 'displayName is required: the group\'s name, as projects will see it.');
  return value.trim().slice(0, 256);
}

function externalId(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw scimError(400, 'invalidValue', 'externalId must be a string.');
  return value.slice(0, 1000);
}

/** Person ids from a SCIM members list: [{ "value": "<person id>" }, ...]. */
function memberIds(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list.map((m) => {
    const id = isRecord(m) ? m['value'] : undefined;
    if (typeof id !== 'string' || !UUID.test(id)) throw scimError(400, 'invalidValue', 'Each member needs "value": the SCIM id of a person created through /Users.');
    return id.toLowerCase();
  });
}

/** A whole Group, as POST and PUT send it. */
export function readGroup(body: unknown): Required<GroupFields> & { members: string[] } {
  if (!isRecord(body)) throw scimError(400, 'invalidSyntax', 'The body must be a SCIM Group: a JSON object with at least displayName.');
  return { displayName: displayName(body['displayName']), externalId: externalId(body['externalId']), members: memberIds(body['members']) };
}

/** members[value eq "<id>"], as Entra ID removes one member. */
const ONE_MEMBER = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i;

/** The changes in a SCIM PatchOp body for a group. Unknown paths are ignored. */
export function readGroupPatch(body: unknown): { fields: GroupFields; members: MemberChange[] } {
  if (!isRecord(body) || !Array.isArray(body['Operations'])) {
    throw scimError(400, 'invalidSyntax', `The body must be a SCIM PatchOp: { "schemas": ["${PATCH_SCHEMA}"], "Operations": [...] }.`);
  }
  const fields: GroupFields = {};
  const members: MemberChange[] = [];
  const apply = (kind: 'add' | 'replace', path: string, value: unknown): void => {
    const lower = path.trim().toLowerCase();
    if (lower === 'displayname') fields.displayName = displayName(value);
    else if (lower === 'externalid') fields.externalId = externalId(value);
    else if (lower === 'members') members.push({ kind: kind === 'add' ? 'add' : 'set', ids: memberIds(value) });
  };
  for (const op of body['Operations'] as unknown[]) {
    if (!isRecord(op) || typeof op['op'] !== 'string') throw scimError(400, 'invalidSyntax', 'Each operation needs "op": add, replace or remove.');
    const kind = op['op'].toLowerCase();
    const path = typeof op['path'] === 'string' ? op['path'].trim() : undefined;
    if (kind === 'remove') {
      if (!path) throw scimError(400, 'noTarget', 'A remove operation needs a path.');
      const one = ONE_MEMBER.exec(path);
      if (one) {
        const id = one[1] ?? '';
        if (!UUID.test(id)) throw scimError(400, 'invalidValue', `"${id}" is not the SCIM id of a person.`);
        members.push({ kind: 'remove', ids: [id.toLowerCase()] });
      } else if (path.toLowerCase() === 'members') {
        // Okta names the members to remove in value; without one, every member goes.
        members.push(op['value'] === undefined ? { kind: 'removeAll' } : { kind: 'remove', ids: memberIds(op['value']) });
      } else if (path.toLowerCase() === 'displayname') {
        throw scimError(400, 'mutability', 'displayName cannot be removed.');
      } else if (path.toLowerCase() === 'externalid') fields.externalId = null;
    } else if (kind === 'add' || kind === 'replace') {
      if (path) apply(kind, path, op['value']);
      else if (isRecord(op['value'])) for (const [key, value] of Object.entries(op['value'])) apply(kind, key, value);
      else throw scimError(400, 'invalidValue', `An ${kind} operation without a path needs an object of attributes as its value.`);
    } else {
      throw scimError(400, 'invalidSyntax', `"${op['op']}" is not a SCIM operation; use add, replace or remove.`);
    }
  }
  return { fields, members };
}

/** The filters directories look groups up with: `displayName eq "x"` or `externalId eq "x"`. */
export function readGroupFilter(filter: string | undefined): { displayName: string } | { externalId: string } | undefined {
  if (filter === undefined || filter.trim() === '') return undefined;
  const match = /^\s*(displayName|externalId)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match) throw scimError(400, 'invalidFilter', `Chainwright understands only the filters displayName eq "..." and externalId eq "..." for groups, not: ${filter}`);
  const value = (match[2] ?? '').replace(/\\(.)/g, '$1');
  return match[1]?.toLowerCase() === 'displayname' ? { displayName: value } : { externalId: value };
}

export function toScimGroup(row: Group, members: { id: string; user_name: string }[] | undefined, base: string): ScimGroup {
  return {
    schemas: [GROUP_SCHEMA],
    id: row.id,
    displayName: row.display_name,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    ...(members ? { members: members.map((m) => ({ value: m.id, display: m.user_name, $ref: `${base}/Users/${m.id}` })) } : {}),
    meta: { resourceType: 'Group', created: row.created_at.toISOString(), lastModified: row.updated_at.toISOString(), location: `${base}/Groups/${row.id}` },
  };
}
