import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { sql, type Transaction } from 'kysely';
import { writeAudit } from '../audit.js';
import { ScimRoute } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import type { Database, Group } from '../db/types.js';
import { DATABASE } from '../injection.js';
import { UUID } from '../projects/lookup.js';
import { readGroup, readGroupFilter, readGroupPatch, toScimGroup, type MemberChange, type ScimGroup } from './groups.js';
import { baseOf, MAX_COUNT, SCIM_CONTENT } from './scim.controller.js';
import { LIST_SCHEMA, scimError } from './users.js';

const ACTOR = { actor: 'scim' };
type Reader = Db | Transaction<Database>;

/** excludedAttributes=members, as directories ask to keep big groups small. */
const withoutMembers = (excluded: string | undefined): boolean => (excluded ?? '').split(',').some((a) => a.trim().toLowerCase() === 'members');

function taken(name: string) {
  return scimError(409, 'uniqueness', `There is already a group named ${name}. Look it up with filter=displayName eq "${name}" and change it instead.`);
}

/**
 * /v1/scim/v2/Groups (build plan 23.3b, ADR 0069): the organisation's directory keeps groups and their members in step.
 * Projects give groups roles (/v1/projects/:projectId/groups), so access follows membership.
 */
@Controller('scim/v2')
@ScimRoute()
export class ScimGroupsController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get('Groups')
  @Header('Content-Type', SCIM_CONTENT)
  async list(
    @Req() req: Request,
    @Query('filter') filter?: string,
    @Query('startIndex') rawStart?: string,
    @Query('count') rawCount?: string,
    @Query('excludedAttributes') excluded?: string,
  ): Promise<unknown> {
    const by = readGroupFilter(filter);
    const startIndex = Math.max(1, Number.parseInt(rawStart ?? '1', 10) || 1);
    const count = Math.min(MAX_COUNT, Math.max(0, Number.parseInt(rawCount ?? String(MAX_COUNT), 10) || 0));
    let query = this.db.selectFrom('groups');
    if (by && 'displayName' in by) query = query.where(sql<string>`lower(display_name)`, '=', by.displayName.toLowerCase());
    if (by && 'externalId' in by) query = query.where('external_id', '=', by.externalId);
    const { total } = await query.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const rows = count === 0 ? [] : await query.selectAll().orderBy('created_at').orderBy('id').offset(startIndex - 1).limit(count).execute();
    const members = withoutMembers(excluded) ? undefined : await membersOf(this.db, rows.map((r) => r.id));
    return {
      schemas: [LIST_SCHEMA],
      totalResults: Number(total),
      startIndex,
      itemsPerPage: rows.length,
      Resources: rows.map((r) => toScimGroup(r, members ? (members.get(r.id) ?? []) : undefined, baseOf(req))),
    };
  }

  @Get('Groups/:id')
  @Header('Content-Type', SCIM_CONTENT)
  async get(@Req() req: Request, @Param('id') id: string, @Query('excludedAttributes') excluded?: string): Promise<ScimGroup> {
    const row = await findGroup(this.db, id);
    const members = withoutMembers(excluded) ? undefined : ((await membersOf(this.db, [row.id])).get(row.id) ?? []);
    return toScimGroup(row, members, baseOf(req));
  }

  @Post('Groups')
  @Header('Content-Type', SCIM_CONTENT)
  async create(@Req() req: Request, @Body() body: unknown): Promise<ScimGroup> {
    const group = readGroup(body);
    const row = await this.db.transaction().execute(async (trx) => {
      if (await nameTaken(trx, group.displayName)) throw taken(group.displayName);
      const created = await trx.insertInto('groups').values({ display_name: group.displayName, external_id: group.externalId }).returningAll().executeTakeFirstOrThrow();
      await changeMembers(trx, created.id, [{ kind: 'set', ids: group.members }]);
      await writeAudit(trx, ACTOR, { action: 'group.create', targetType: 'group', targetId: created.id, details: { displayName: created.display_name, members: group.members.length } });
      return created;
    });
    req.res?.status(201).location(`${baseOf(req)}/Groups/${row.id}`);
    return toScimGroup(row, (await membersOf(this.db, [row.id])).get(row.id) ?? [], baseOf(req));
  }

  @Put('Groups/:id')
  @Header('Content-Type', SCIM_CONTENT)
  async replace(@Req() req: Request, @Param('id') id: string, @Body() body: unknown): Promise<ScimGroup> {
    const group = readGroup(body);
    const row = await this.change(id, { displayName: group.displayName, externalId: group.externalId }, [{ kind: 'set', ids: group.members }]);
    return toScimGroup(row, (await membersOf(this.db, [row.id])).get(row.id) ?? [], baseOf(req));
  }

  /** Answers 204, as Entra ID and Okta expect for member changes; GET shows the result. */
  @Patch('Groups/:id')
  @HttpCode(204)
  async patch(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    const { fields, members } = readGroupPatch(body);
    await this.change(id, fields, members);
  }

  /** Deletes the group, its members' places in it, and the roles projects gave it. */
  @Delete('Groups/:id')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await findGroup(trx, id, true);
      await trx.deleteFrom('groups').where('id', '=', row.id).execute();
      await writeAudit(trx, ACTOR, { action: 'group.remove', targetType: 'group', targetId: row.id, details: { displayName: row.display_name } });
    });
  }

  private async change(id: string, fields: { displayName?: string; externalId?: string | null }, members: MemberChange[]): Promise<Group> {
    return this.db.transaction().execute(async (trx) => {
      const before = await findGroup(trx, id, true);
      if (fields.displayName !== undefined && fields.displayName.toLowerCase() !== before.display_name.toLowerCase() && (await nameTaken(trx, fields.displayName))) {
        throw taken(fields.displayName);
      }
      const row = await trx
        .updateTable('groups')
        .set({
          ...(fields.displayName !== undefined ? { display_name: fields.displayName } : {}),
          ...(fields.externalId !== undefined ? { external_id: fields.externalId } : {}),
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', before.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const { added, removed } = await changeMembers(trx, row.id, members);
      const renamed = row.display_name !== before.display_name;
      if (renamed || added.length > 0 || removed.length > 0 || row.external_id !== before.external_id) {
        await writeAudit(trx, ACTOR, {
          action: 'group.update',
          targetType: 'group',
          targetId: row.id,
          details: { displayName: row.display_name, ...(renamed ? { previousName: before.display_name } : {}), added, removed },
        });
      }
      return row;
    });
  }
}

async function nameTaken(db: Reader, name: string): Promise<boolean> {
  return (await db.selectFrom('groups').select('id').where(sql<string>`lower(display_name)`, '=', name.toLowerCase()).executeTakeFirst()) !== undefined;
}

async function findGroup(db: Reader, id: string, lock = false): Promise<Group> {
  const missing = scimError(404, undefined, `There is no group with id ${id} in Chainwright. Look it up with filter=displayName eq "...".`);
  if (!UUID.test(id)) throw missing;
  let query = db.selectFrom('groups').selectAll().where('id', '=', id);
  if (lock) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  if (!row) throw missing;
  return row;
}

/** Each group's members who have not been removed, by user name. */
async function membersOf(db: Reader, groupIds: string[]): Promise<Map<string, { id: string; user_name: string }[]>> {
  const out = new Map<string, { id: string; user_name: string }[]>();
  if (groupIds.length === 0) return out;
  const rows = await db
    .selectFrom('group_members as m')
    .innerJoin('people as p', 'p.id', 'm.person_id')
    .select(['m.group_id', 'p.id', 'p.user_name'])
    .where('m.group_id', 'in', groupIds)
    .where('p.removed_at', 'is', null)
    .orderBy('p.user_name')
    .execute();
  for (const row of rows) out.set(row.group_id, [...(out.get(row.group_id) ?? []), { id: row.id, user_name: row.user_name }]);
  return out;
}

/** Applies member changes in order; refuses ids that are not people SCIM created. Returns who was added and removed. */
async function changeMembers(trx: Transaction<Database>, groupId: string, changes: MemberChange[]): Promise<{ added: string[]; removed: string[] }> {
  const named = [...new Set(changes.flatMap((c) => (c.kind === 'removeAll' || c.kind === 'remove' ? [] : c.ids)))];
  if (named.length > 0) {
    const known = new Set((await trx.selectFrom('people').select('id').where('id', 'in', named).where('removed_at', 'is', null).execute()).map((p) => p.id));
    const unknown = named.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw scimError(400, 'invalidValue', `No person has the id ${unknown.join(', ')} in Chainwright. Create people through /Users before adding them to groups.`);
    }
  }
  const start = new Set((await trx.selectFrom('group_members').select('person_id').where('group_id', '=', groupId).execute()).map((m) => m.person_id));
  const now = new Set(start);
  for (const change of changes) {
    if (change.kind === 'removeAll') now.clear();
    else if (change.kind === 'set') {
      now.clear();
      for (const id of change.ids) now.add(id);
    } else if (change.kind === 'add') for (const id of change.ids) now.add(id);
    else for (const id of change.ids) now.delete(id);
  }
  const added = [...now].filter((id) => !start.has(id));
  const removed = [...start].filter((id) => !now.has(id));
  if (added.length > 0) await trx.insertInto('group_members').values(added.map((person_id) => ({ group_id: groupId, person_id }))).execute();
  if (removed.length > 0) await trx.deleteFrom('group_members').where('group_id', '=', groupId).where('person_id', 'in', removed).execute();
  return { added, removed };
}
