import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import type { Db } from '../db/database.js';
import { ROLES, type Role } from '../db/types.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { canAccessProject, canGrant, CurrentPrincipal, RequireRole, type Principal } from './principal.js';
import { displayPrefix, generateToken, hashToken } from './tokens.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CreateTokenBody = z.strictObject({
  name: z.string().trim().min(1, 'give the token a name, for example "jenkins-payments"').max(100),
  role: z.enum(ROLES, { message: `role must be one of: ${ROLES.join(', ')}` }),
  /** Project id or slug. Omit for a token that works on every project (needs an all-projects token). */
  project: z.string().trim().min(1).optional(),
  expiresInDays: z.number().int().min(1).max(3650).optional(),
});
type CreateTokenBody = z.infer<typeof CreateTokenBody>;

const ListTokensQuery = z.object({
  includeRevoked: z.enum(['true', 'false']).optional(),
});
type ListTokensQuery = z.infer<typeof ListTokensQuery>;

export interface TokenView {
  id: string;
  name: string;
  role: Role;
  project: { id: string; slug: string } | null;
  prefix: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedToken extends TokenView {
  /** The token itself. Shown only in this response; it cannot be retrieved later. */
  token: string;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** POST, GET and DELETE /v1/tokens (build plan slice 1.4). */
@Controller('tokens')
@RequireRole('admin')
export class TokensController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Post()
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(CreateTokenBody)) body: CreateTokenBody,
  ): Promise<CreatedToken> {
    const project = body.project !== undefined ? await this.findProject(body.project, principal) : null;
    // A project-limited caller's tokens are limited to the same project unless they say otherwise.
    const projectId = project?.id ?? principal.projectId;
    if (!canGrant(principal, body.role, projectId)) {
      throw new ApiError(
        403,
        'forbidden',
        principal.projectId !== null && projectId !== principal.projectId
          ? 'Your token is limited to one project, so it can only create tokens for that project.'
          : `You cannot create a token with the ${body.role} role, because your own token has the ${principal.role} role.`,
      );
    }

    const token = generateToken();
    const expiresAt = body.expiresInDays !== undefined ? new Date(Date.now() + body.expiresInDays * 86_400_000) : null;
    const row = await this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('api_tokens')
        .values({
          name: body.name,
          token_hash: hashToken(token),
          token_prefix: displayPrefix(token),
          role: body.role,
          project_id: projectId,
          created_by: principal.actor,
          expires_at: expiresAt,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'token.create',
        targetType: 'api_token',
        targetId: inserted.id,
        details: { name: body.name, role: body.role, projectId, expiresAt: iso(expiresAt) },
      });
      return inserted;
    });

    const slug = project?.slug ?? (projectId !== null ? await this.slugOf(projectId) : null);
    return {
      id: row.id,
      name: row.name,
      role: row.role,
      project: projectId !== null && slug !== null ? { id: projectId, slug } : null,
      prefix: row.token_prefix,
      createdBy: row.created_by,
      createdAt: row.created_at.toISOString(),
      expiresAt: iso(row.expires_at),
      lastUsedAt: null,
      revokedAt: null,
      token,
    };
  }

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ListTokensQuery, 'query string')) query: ListTokensQuery,
  ): Promise<{ tokens: TokenView[] }> {
    let q = this.db
      .selectFrom('api_tokens as t')
      .leftJoin('projects as p', 'p.id', 't.project_id')
      .select([
        't.id',
        't.name',
        't.role',
        't.project_id',
        'p.slug',
        't.token_prefix',
        't.created_by',
        't.created_at',
        't.expires_at',
        't.last_used_at',
        't.revoked_at',
      ])
      .orderBy('t.created_at', 'desc');
    if (principal.projectId !== null) q = q.where('t.project_id', '=', principal.projectId);
    if (query.includeRevoked !== 'true') q = q.where('t.revoked_at', 'is', null);
    const rows = await q.execute();
    return {
      tokens: rows.map((r) => ({
        id: r.id,
        name: r.name,
        role: r.role,
        project: r.project_id !== null && r.slug !== null ? { id: r.project_id, slug: r.slug } : null,
        prefix: r.token_prefix,
        createdBy: r.created_by,
        createdAt: r.created_at.toISOString(),
        expiresAt: iso(r.expires_at),
        lastUsedAt: iso(r.last_used_at),
        revokedAt: iso(r.revoked_at),
      })),
    };
  }

  @Delete(':tokenId')
  @HttpCode(204)
  async revoke(@CurrentPrincipal() principal: Principal, @Param('tokenId') tokenId: string): Promise<void> {
    const notFound = new ApiError(
      404,
      'token_not_found',
      `No token with id "${tokenId}" exists that you can manage. List tokens with GET /v1/tokens.`,
    );
    if (!UUID.test(tokenId)) throw notFound;
    const row = await this.db
      .selectFrom('api_tokens')
      .select(['id', 'role', 'project_id', 'revoked_at'])
      .where('id', '=', tokenId)
      .executeTakeFirst();
    if (!row || (row.project_id !== null ? !canAccessProject(principal, row.project_id) : principal.projectId !== null)) {
      throw notFound;
    }
    if (!canGrant(principal, row.role, row.project_id)) {
      throw new ApiError(
        403,
        'forbidden',
        `You cannot revoke a token with the ${row.role} role, because your own token has the ${principal.role} role.`,
      );
    }
    if (row.revoked_at !== null) return;
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('api_tokens').set({ revoked_at: sql<Date>`now()` }).where('id', '=', row.id).execute();
      await writeAudit(trx, principal, { action: 'token.revoke', targetType: 'api_token', targetId: row.id });
    });
  }

  private async findProject(ref: string, principal: Principal): Promise<{ id: string; slug: string }> {
    const row = await this.db
      .selectFrom('projects')
      .select(['id', 'slug'])
      .where((eb) => (UUID.test(ref) ? eb.or([eb('id', '=', ref), eb('slug', '=', ref)]) : eb('slug', '=', ref)))
      .executeTakeFirst();
    if (!row || !canAccessProject(principal, row.id)) {
      throw new ApiError(404, 'project_not_found', `No project "${ref}" exists that you can access. Check the project's slug or id.`);
    }
    return row;
  }

  private async slugOf(projectId: string): Promise<string | null> {
    const row = await this.db.selectFrom('projects').select('slug').where('id', '=', projectId).executeTakeFirst();
    return row?.slug ?? null;
  }
}
