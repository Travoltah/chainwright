import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { sql } from 'kysely';
import { writeAudit } from '../audit.js';
import { ScimRoute } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import type { Person } from '../db/types.js';
import { UUID } from '../projects/lookup.js';
import { GROUP_SCHEMA } from './groups.js';
import { LIST_SCHEMA, readFilter, readPatch, readUser, scimError, toScimUser, USER_SCHEMA, type PersonFields, type ScimUser } from './users.js';
import { DATABASE } from '../injection.js';

export const SCIM_CONTENT = 'application/scim+json';
const SCIM = SCIM_CONTENT;
const ACTOR = { actor: 'scim' };
export const MAX_COUNT = 200;

const columns = (f: PersonFields) => ({
  ...(f.userName !== undefined ? { user_name: f.userName } : {}),
  ...(f.externalId !== undefined ? { external_id: f.externalId } : {}),
  ...(f.displayName !== undefined ? { display_name: f.displayName } : {}),
  ...(f.givenName !== undefined ? { given_name: f.givenName } : {}),
  ...(f.familyName !== undefined ? { family_name: f.familyName } : {}),
  ...(f.email !== undefined ? { email: f.email } : {}),
  ...(f.active !== undefined ? { active: f.active } : {}),
});

/** Where this API's SCIM lives, as the caller reached it. */
export function baseOf(req: Request): string {
  return `${req.protocol}://${req.get('host') ?? 'localhost'}/v1/scim/v2`;
}

function taken(userName: string) {
  return scimError(409, 'uniqueness', `There is already a person with userName ${userName}. Look them up with filter=userName eq "${userName}" and change them instead.`);
}

/**
 * /v1/scim/v2 (build plan 23.3a, ADR 0068): an organisation's directory (Entra ID, Okta, ...) keeps Chainwright's
 * people in step. Only CW_SCIM_TOKEN is accepted here. A person turned off or removed is refused by the API even with
 * a valid Keycloak sign-in.
 */
@Controller('scim/v2')
@ScimRoute()
export class ScimController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get('ServiceProviderConfig')
  @Header('Content-Type', SCIM)
  serviceProviderConfig(@Req() req: Request): unknown {
    return {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_COUNT },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The value of CW_SCIM_TOKEN', primary: true }],
      meta: { resourceType: 'ServiceProviderConfig', location: `${baseOf(req)}/ServiceProviderConfig` },
    };
  }

  @Get('ResourceTypes')
  @Header('Content-Type', SCIM)
  resourceTypes(@Req() req: Request): unknown {
    const type = (name: string, endpoint: string, schema: string) => ({
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
      id: name,
      name,
      endpoint,
      schema,
      meta: { resourceType: 'ResourceType', location: `${baseOf(req)}/ResourceTypes/${name}` },
    });
    const types = [type('User', '/Users', USER_SCHEMA), type('Group', '/Groups', GROUP_SCHEMA)];
    return { schemas: [LIST_SCHEMA], totalResults: types.length, startIndex: 1, itemsPerPage: types.length, Resources: types };
  }

  @Get('Schemas')
  @Header('Content-Type', SCIM)
  schemas(@Req() req: Request): unknown {
    const attr = (name: string, extra: Record<string, unknown> = {}) => ({ name, type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...extra });
    const user = {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
      id: USER_SCHEMA,
      name: 'User',
      description: 'A person who signs in to Chainwright through Keycloak',
      attributes: [
        attr('userName', { required: true, uniqueness: 'server', description: 'The Keycloak username, matched without regard to case' }),
        attr('externalId', { caseExact: true }),
        attr('displayName'),
        attr('name', { type: 'complex', subAttributes: [attr('givenName'), attr('familyName')] }),
        attr('emails', { type: 'complex', multiValued: true, subAttributes: [attr('value'), attr('type'), attr('primary', { type: 'boolean' })] }),
        attr('active', { type: 'boolean', description: 'false refuses the person, even with a valid sign-in' }),
      ],
      meta: { resourceType: 'Schema', location: `${baseOf(req)}/Schemas/${USER_SCHEMA}` },
    };
    const group = {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
      id: GROUP_SCHEMA,
      name: 'Group',
      description: 'A group of people; projects give groups roles',
      attributes: [
        attr('displayName', { required: true, uniqueness: 'server', description: 'Unique without regard to case; projects name the group by it' }),
        attr('externalId', { caseExact: true }),
        attr('members', { type: 'complex', multiValued: true, subAttributes: [attr('value', { description: 'The SCIM id of a person' }), attr('display', { mutability: 'readOnly' })] }),
      ],
      meta: { resourceType: 'Schema', location: `${baseOf(req)}/Schemas/${GROUP_SCHEMA}` },
    };
    return { schemas: [LIST_SCHEMA], totalResults: 2, startIndex: 1, itemsPerPage: 2, Resources: [user, group] };
  }

  @Get('Users')
  @Header('Content-Type', SCIM)
  async list(@Req() req: Request, @Query('filter') filter?: string, @Query('startIndex') rawStart?: string, @Query('count') rawCount?: string): Promise<unknown> {
    const by = readFilter(filter);
    const startIndex = Math.max(1, Number.parseInt(rawStart ?? '1', 10) || 1);
    const count = Math.min(MAX_COUNT, Math.max(0, Number.parseInt(rawCount ?? String(MAX_COUNT), 10) || 0));
    let query = this.db.selectFrom('people').where('removed_at', 'is', null);
    if (by && 'userName' in by) query = query.where('user_name', '=', by.userName);
    if (by && 'externalId' in by) query = query.where('external_id', '=', by.externalId);
    const { total } = await query.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const rows = count === 0 ? [] : await query.selectAll().orderBy('created_at').orderBy('id').offset(startIndex - 1).limit(count).execute();
    return { schemas: [LIST_SCHEMA], totalResults: Number(total), startIndex, itemsPerPage: rows.length, Resources: rows.map((r) => toScimUser(r, baseOf(req))) };
  }

  @Get('Users/:id')
  @Header('Content-Type', SCIM)
  async get(@Req() req: Request, @Param('id') id: string): Promise<ScimUser> {
    return toScimUser(await this.find(this.db, id), baseOf(req));
  }

  @Post('Users')
  @Header('Content-Type', SCIM)
  async create(@Req() req: Request, @Body() body: unknown): Promise<ScimUser> {
    const user = readUser(body);
    const row = await this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('people').select(['id', 'removed_at']).where('user_name', '=', user.userName).forUpdate().executeTakeFirst();
      if (before && before.removed_at === null) throw taken(user.userName);
      // Someone removed earlier comes back as a new person, with a new id.
      if (before) await trx.deleteFrom('people').where('id', '=', before.id).execute();
      const created = await trx.insertInto('people').values({ ...columns(user), user_name: user.userName }).returningAll().executeTakeFirstOrThrow();
      await writeAudit(trx, ACTOR, { action: 'person.create', targetType: 'person', targetId: created.id, details: { userName: created.user_name, active: created.active } });
      return created;
    });
    req.res?.status(201).location(`${baseOf(req)}/Users/${row.id}`);
    return toScimUser(row, baseOf(req));
  }

  @Put('Users/:id')
  @Header('Content-Type', SCIM)
  async replace(@Req() req: Request, @Param('id') id: string, @Body() body: unknown): Promise<ScimUser> {
    return toScimUser(await this.change(id, readUser(body)), baseOf(req));
  }

  @Patch('Users/:id')
  @Header('Content-Type', SCIM)
  async patch(@Req() req: Request, @Param('id') id: string, @Body() body: unknown): Promise<ScimUser> {
    return toScimUser(await this.change(id, readPatch(body)), baseOf(req));
  }

  /** Removes the person from Chainwright: they are refused from now on, and SCIM no longer lists them. */
  @Delete('Users/:id')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await this.find(trx, id, true);
      await trx.updateTable('people').set({ active: false, removed_at: sql<Date>`now()`, updated_at: sql<Date>`now()` }).where('id', '=', row.id).execute();
      // A removed person leaves their groups (ADR 0069).
      await trx.deleteFrom('group_members').where('person_id', '=', row.id).execute();
      await writeAudit(trx, ACTOR, { action: 'person.remove', targetType: 'person', targetId: row.id, details: { userName: row.user_name } });
    });
  }

  private async change(id: string, fields: PersonFields): Promise<Person> {
    return this.db.transaction().execute(async (trx) => {
      const before = await this.find(trx, id, true);
      if (fields.userName !== undefined && fields.userName !== before.user_name) {
        const other = await trx.selectFrom('people').select(['id', 'removed_at']).where('user_name', '=', fields.userName).executeTakeFirst();
        if (other && other.removed_at === null) throw taken(fields.userName);
        if (other) await trx.deleteFrom('people').where('id', '=', other.id).execute();
      }
      const row = await trx.updateTable('people').set({ ...columns(fields), updated_at: sql<Date>`now()` }).where('id', '=', before.id).returningAll().executeTakeFirstOrThrow();
      const changed = Object.keys(columns(fields)).filter((k) => (before as unknown as Record<string, unknown>)[k] !== (row as unknown as Record<string, unknown>)[k]);
      if (changed.length > 0) {
        await writeAudit(trx, ACTOR, { action: 'person.update', targetType: 'person', targetId: row.id, details: { userName: row.user_name, changed, active: row.active } });
      }
      return row;
    });
  }

  private async find(db: Pick<Db, 'selectFrom'>, id: string, lock = false): Promise<Person> {
    const missing = scimError(404, undefined, `There is no person with id ${id} in Chainwright. They may have been removed; look them up with filter=userName eq "...".`);
    if (!UUID.test(id)) throw missing;
    let query = db.selectFrom('people').selectAll().where('id', '=', id).where('removed_at', 'is', null);
    if (lock) query = query.forUpdate();
    const row = await query.executeTakeFirst();
    if (!row) throw missing;
    return row;
  }
}
