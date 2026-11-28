/**
 * The studio's sign-in session, kept in an encrypted, httpOnly cookie (ADR 0026). The browser never sees the
 * Keycloak tokens: the studio server reads the cookie and calls the API with the access token.
 */
import { createHash } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';

export const SESSION_COOKIE = 'cw_session';
export const LOGIN_COOKIE = 'cw_login';

export interface Session {
  accessToken: string;
  refreshToken: string;
  /** Seconds since the epoch when the access token expires. */
  accessExpires: number;
  /** Seconds since the epoch when the refresh token expires; after that the user signs in again. */
  refreshExpires: number;
}

/** What the studio remembers between sending the browser to Keycloak and it coming back. */
export interface LoginState {
  state: string;
  verifier: string;
  /** Where to go after signing in: a path on the studio. */
  returnTo: string;
}

function keyFrom(secret: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(secret, 'utf8').digest());
}

/** Encrypts a value for a cookie (JWE, dir + A256GCM), valid until `expires` (seconds since the epoch). */
export async function seal(value: Session | LoginState, secret: string, expires: number): Promise<string> {
  return new EncryptJWT({ v: value }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }).setIssuedAt().setExpirationTime(expires).encrypt(keyFrom(secret));
}

/** Decrypts a cookie value, or returns undefined when it is missing, tampered with or expired. */
export async function unseal<T extends Session | LoginState>(sealed: string | undefined, secret: string): Promise<T | undefined> {
  if (!sealed) return undefined;
  try {
    const { payload } = await jwtDecrypt(sealed, keyFrom(secret), { clockTolerance: 5 });
    return payload['v'] as T;
  } catch {
    return undefined;
  }
}

/** A path on the studio to return to after signing in; anything else (another site, `//host`) becomes `/`. */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  return value;
}
