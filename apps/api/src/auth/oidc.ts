import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { ROLES, type Role } from '../db/types.js';
import { ApiError } from '../errors.js';
import type { Principal } from './principal.js';
import { roleRank } from './tokens.js';

/** Single sign-on settings (CW_OIDC_*): who issues the tokens, where its keys are, and which audience to expect. */
export interface OidcSettings {
  /** The `iss` every token must carry, e.g. http://localhost:8080/realms/chainwright. */
  issuer: string;
  /** Where the issuer publishes its signing keys. Defaults to Keycloak's path under the issuer. */
  jwksUrl: string;
  /** The `aud` every token must carry; also the Keycloak client whose roles map onto Chainwright roles. */
  audience: string;
}

/** Keycloak's key set path, under a realm's issuer URL. */
export function keycloakJwksUrl(issuer: string): string {
  return `${issuer.replace(/\/$/, '')}/protocol/openid-connect/certs`;
}

/** True when a bearer value looks like a JWT (three base64url parts), not an API token. */
export function looksLikeJwt(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}

interface KeycloakClaims extends JWTPayload {
  preferred_username?: string;
  name?: string;
  resource_access?: Record<string, { roles?: unknown }>;
}

/** The highest Chainwright role among the client roles a token carries for the audience. */
export function roleFromClaims(claims: KeycloakClaims, audience: string): Role | undefined {
  const raw = claims.resource_access?.[audience]?.roles;
  const roles = (Array.isArray(raw) ? raw : []).filter((r): r is Role => typeof r === 'string' && (ROLES as readonly string[]).includes(r));
  return roles.sort((a, b) => roleRank(b) - roleRank(a))[0];
}

export interface OidcVerifier {
  /** Checks a token and turns it into a principal, or throws an ApiError with a plain message. */
  verify(token: string): Promise<Principal>;
}

/** Verifies sign-in tokens from the configured issuer (Keycloak) against its published keys. */
export function createOidcVerifier(settings: OidcSettings, keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(settings.jwksUrl))): OidcVerifier {
  return {
    async verify(token) {
      let claims: KeycloakClaims;
      try {
        ({ payload: claims } = await jwtVerify<KeycloakClaims>(token, keys, {
          issuer: settings.issuer,
          audience: settings.audience,
          algorithms: ['RS256', 'PS256', 'ES256'],
          clockTolerance: 30,
        }));
      } catch (e) {
        throw describe(e, settings);
      }
      const who = claims.preferred_username ?? claims.sub ?? 'unknown';
      const role = roleFromClaims(claims, settings.audience);
      if (!role) {
        throw new ApiError(
          403,
          'no_role',
          `You are signed in as ${who}, but your account has no Chainwright role. Ask an admin to give you one in Keycloak: client "${settings.audience}", role owner, admin, author, runner or viewer.`,
        );
      }
      return {
        kind: 'user',
        id: claims.sub ?? who,
        role,
        roleFrom: 'account',
        username: who.toLowerCase(),
        projectId: null,
        actor: `user:${who}`,
        ...(claims.name ? { name: claims.name } : { name: who }),
      };
    },
  };
}

function describe(e: unknown, settings: OidcSettings): ApiError {
  if (e instanceof errors.JWTExpired) {
    return new ApiError(401, 'token_expired', 'Your sign-in has expired. Sign in again.');
  }
  if (e instanceof errors.JWTClaimValidationFailed) {
    if (e.claim === 'iss') {
      return new ApiError(401, 'invalid_token', `This sign-in token was issued by another server, not ${settings.issuer}. Sign in through the Chainwright studio, or check CW_OIDC_ISSUER.`);
    }
    if (e.claim === 'aud') {
      return new ApiError(401, 'invalid_token', `This sign-in token is not meant for the Chainwright API (audience "${settings.audience}"). Check the studio's Keycloak client adds that audience.`);
    }
    return new ApiError(401, 'invalid_token', `This sign-in token is not valid (${e.claim}). Sign in again.`);
  }
  const badToken =
    e instanceof errors.JWSSignatureVerificationFailed ||
    e instanceof errors.JWKSNoMatchingKey ||
    e instanceof errors.JWSInvalid ||
    e instanceof errors.JWTInvalid ||
    e instanceof errors.JOSEAlgNotAllowed;
  // Anything else means the key set could not be fetched: a network error, a timeout or a bad answer.
  if (!badToken && (e instanceof errors.JWKSTimeout || e instanceof errors.JWKSInvalid || !(e instanceof errors.JOSEError) || /JSON Web Key Set/.test(e.message))) {
    return new ApiError(
      503,
      'sign_in_unavailable',
      `The API cannot read the sign-in server's keys at ${settings.jwksUrl}, so it cannot check your token. Try again shortly, or check CW_OIDC_JWKS_URL.`,
    );
  }
  return new ApiError(401, 'invalid_token', 'This sign-in token is not valid. Sign in again.');
}
