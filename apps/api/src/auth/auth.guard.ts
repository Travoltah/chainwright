import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { sql } from 'kysely';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { Role } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { createOidcVerifier, looksLikeJwt, type OidcVerifier } from './oidc.js';
import { PUBLIC_ROUTE, REQUIRED_ROLE, SCIM_ROUTE, type AuthenticatedRequest, type Principal } from './principal.js';
import { inProject, projectOfRequest } from './project-roles.js';
import { hashToken, parseAuthorization, roleAtLeast, sameToken } from './tokens.js';

/**
 * Checks `Authorization: Bearer <token>` on every route not marked {@link Public}, then the route's
 * {@link RequireRole} (set through RequireAction). Registered globally, so a new route is protected unless it opts out.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly oidc: OidcVerifier | undefined;

  constructor(
    private readonly reflector: Reflector,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {
    this.oidc = config.oidc ? (config.oidcKeys ? createOidcVerifier(config.oidc, config.oidcKeys) : createOidcVerifier(config.oidc)) : undefined;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets)) return true;

    const http = context.switchToHttp();
    const req = http.getRequest<AuthenticatedRequest>();
    const res = http.getResponse<Response>();
    const scim = this.reflector.getAllAndOverride<boolean>(SCIM_ROUTE, targets) === true;
    try {
      req.principal = scim ? this.authenticateScim(req.headers.authorization) : await this.authenticate(req.headers.authorization);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      throw err;
    }
    if (scim) return true;

    // While SCIM is on, a person the organisation's directory turned off or removed is refused, whatever Keycloak
    // says (ADR 0068).
    if (this.config.scimToken !== undefined && req.principal.kind === 'user' && req.principal.username !== undefined) {
      const person = await this.db.selectFrom('people').select(['active', 'removed_at']).where('user_name', '=', req.principal.username).executeTakeFirst();
      if (person && (!person.active || person.removed_at !== null)) {
        throw new ApiError(
          403,
          'account_disabled',
          `Your account (${req.principal.username}) is ${person.removed_at !== null ? 'removed from' : 'turned off in'} your organisation's directory, so Chainwright refuses it. Ask your directory admin if this is a mistake.`,
        );
      }
    }

    // A signed-in person may have a role of their own in the project this request is about (ADR 0067).
    if (req.principal.kind === 'user') {
      const projectId = await projectOfRequest(this.db, req.params as Record<string, string | undefined>);
      if (projectId !== null) req.principal = await inProject(this.db, req.principal, projectId);
    }

    const required = this.reflector.getAllAndOverride<Role>(REQUIRED_ROLE, targets) ?? 'viewer';
    if (!roleAtLeast(req.principal.role, required)) {
      const { kind, role, roleFrom, roleGroup } = req.principal;
      throw new ApiError(
        403,
        'forbidden',
        kind !== 'user'
          ? `This needs the ${required} role or higher; your token has the ${role} role. Ask an admin for a token with more access.`
          : roleFrom === 'project'
            ? `This needs the ${required} role or higher; your role in this project is ${role}. Ask an admin of the project for more access.`
            : roleFrom === 'group'
              ? `This needs the ${required} role or higher; your role in this project is ${role}, from your group ${roleGroup ?? ''}. Ask an admin of the project for more access.`
            : `This needs the ${required} role or higher; your account has the ${role} role. Ask an admin to give you more access in Keycloak, or a role in this project.`,
      );
    }
    return true;
  }

  /** SCIM routes take only CW_SCIM_TOKEN; without it set, SCIM is off. */
  private authenticateScim(header: string | undefined): Principal {
    const expected = this.config.scimToken;
    if (expected === undefined) {
      throw new ApiError(404, 'scim_off', 'SCIM is turned off on this API. Set CW_SCIM_TOKEN to at least 32 random characters, and give your directory the same token.');
    }
    const parsed = parseAuthorization(header);
    if (parsed.kind !== 'bearer') {
      throw new ApiError(401, 'unauthenticated', 'SCIM requests need the SCIM token in the header "Authorization: Bearer <token>". It is the value of CW_SCIM_TOKEN.');
    }
    if (!sameToken(parsed.token, expected)) {
      throw new ApiError(401, 'invalid_token', 'This is not the SCIM token. Give your directory the value of CW_SCIM_TOKEN; API tokens and sign-ins do not work here.');
    }
    return { kind: 'scim', id: 'scim', role: 'viewer', projectId: null, actor: 'scim' };
  }

  private async authenticate(header: string | undefined): Promise<Principal> {
    const parsed = parseAuthorization(header);
    if (parsed.kind === 'missing') {
      throw new ApiError(
        401,
        'unauthenticated',
        'This request needs an API token. Send it in the header "Authorization: Bearer <token>". An admin can create one with POST /v1/tokens.',
      );
    }
    if (parsed.kind === 'malformed') {
      throw new ApiError(
        401,
        'unauthenticated',
        'The Authorization header is not in the right form. Send "Authorization: Bearer <token>", with one space and no quotes.',
      );
    }

    const bootstrap = this.config.bootstrapToken;
    if (bootstrap !== undefined && sameToken(parsed.token, bootstrap)) {
      return { kind: 'bootstrap', id: 'bootstrap', role: 'owner', projectId: null, actor: 'bootstrap' };
    }

    // Sign-in tokens from Keycloak are JWTs; API tokens start with cwt_.
    if (looksLikeJwt(parsed.token)) {
      if (this.oidc) return this.oidc.verify(parsed.token);
      throw new ApiError(
        401,
        'invalid_token',
        'This looks like a sign-in token, but the API is not set up for single sign-on (CW_OIDC_ISSUER is not set). Use an API token, or ask an admin to set it up.',
      );
    }

    const row = await this.db
      .selectFrom('api_tokens')
      .select(['id', 'role', 'project_id', 'expires_at', 'revoked_at'])
      .where('token_hash', '=', hashToken(parsed.token))
      .executeTakeFirst();
    if (!row) {
      throw new ApiError(
        401,
        'invalid_token',
        'This API token is not recognised. Check that it was copied in full, or ask an admin for a new one.',
      );
    }
    if (row.revoked_at !== null) {
      throw new ApiError(401, 'token_revoked', 'This API token has been revoked. Ask an admin for a new one.');
    }
    if (row.expires_at !== null && row.expires_at.getTime() <= Date.now()) {
      throw new ApiError(
        401,
        'token_expired',
        `This API token expired on ${row.expires_at.toISOString()}. Ask an admin for a new one.`,
      );
    }

    // Record use at most once a minute per token, so busy CI jobs do not write on every request.
    await this.db
      .updateTable('api_tokens')
      .set({ last_used_at: sql<Date>`now()` })
      .where('id', '=', row.id)
      .where((eb) => eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<', sql<Date>`now() - interval '1 minute'`)]))
      .execute();

    return { kind: 'token', id: row.id, role: row.role, projectId: row.project_id, actor: `token:${row.id}` };
  }
}
