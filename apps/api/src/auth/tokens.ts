import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ROLES, type Role } from '../db/types.js';

/** Every API token starts with this, so secret scanners and people can recognise one. */
export const TOKEN_PREFIX = 'cwt_';

/** A new random token: `cwt_` plus 32 random bytes in base64url (43 characters). */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/**
 * SHA-256 of the token, hex. Tokens are long random values, so a slow password hash adds no protection;
 * a plain hash means a database leak exposes no usable token (ADR 0016).
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The part of a token shown in listings, for example `cwt_Ab3dE6gH`. */
export function displayPrefix(token: string): string {
  return token.slice(0, TOKEN_PREFIX.length + 8);
}

/** Compares two tokens in constant time. */
export function sameToken(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(hashToken(a), 'hex'), Buffer.from(hashToken(b), 'hex'));
}

export function roleRank(role: Role): number {
  return ROLES.indexOf(role);
}

/** True when `role` can do everything `required` can. */
export function roleAtLeast(role: Role, required: Role): boolean {
  return roleRank(role) >= roleRank(required);
}

export type ParsedAuthorization =
  | { kind: 'missing' }
  | { kind: 'malformed' }
  | { kind: 'bearer'; token: string };

/** Reads `Authorization: Bearer <token>`. */
export function parseAuthorization(header: string | undefined): ParsedAuthorization {
  if (header === undefined || header.trim() === '') return { kind: 'missing' };
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  if (!match || match[1] === undefined) return { kind: 'malformed' };
  return { kind: 'bearer', token: match[1] };
}
