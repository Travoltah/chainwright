/**
 * Keycloak sign-in for the studio: the authorization code flow with PKCE, run by the studio server (ADR 0026).
 * The studio is a public client, so it holds no client secret.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { StudioConfig } from './config.js';
import type { Session } from './session.js';

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function createPkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function randomState(): string {
  return randomBytes(16).toString('base64url');
}

export const callbackUrl = (config: StudioConfig): string => `${config.publicUrl}/auth/callback`;

/**
 * Where to send the browser to sign in. With `provider`, the alias of an identity provider Keycloak brokers, Keycloak
 * skips its own page and goes straight to that provider (`kc_idp_hint`, ADR 0070).
 */
export function authorizeUrl(config: StudioConfig, state: string, challenge: string, provider?: string): string {
  const url = new URL(`${config.issuer}/protocol/openid-connect/auth`);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    scope: 'openid',
    redirect_uri: callbackUrl(config),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(provider !== undefined ? { kc_idp_hint: provider } : {}),
  }).toString();
  return url.toString();
}

/**
 * Ends the Keycloak session too, from the studio server with the refresh token, so signing out needs no extra
 * confirmation page. Returns false when Keycloak could not be told (the studio session is forgotten anyway).
 */
export async function endKeycloakSession(config: StudioConfig, session: Session, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${config.internalIssuer}/protocol/openid-connect/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.clientId, refresh_token: session.refreshToken }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export class SignInError extends Error {
  override name = 'SignInError';
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_expires_in?: number;
  error?: string;
  error_description?: string;
}

async function tokenRequest(config: StudioConfig, form: Record<string, string>, fetchImpl: typeof fetch, now: number): Promise<Session> {
  const endpoint = `${config.internalIssuer}/protocol/openid-connect/token`;
  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.clientId, ...form }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new SignInError(`The studio cannot reach Keycloak at ${endpoint}. Check that Keycloak is running and CW_STUDIO_OIDC_INTERNAL_ISSUER is right.`);
  }
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !body.access_token || !body.refresh_token) {
    const why = body.error_description ?? body.error ?? `HTTP ${res.status}`;
    throw new SignInError(`Keycloak did not complete the sign-in (${why}). Try signing in again.`);
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    accessExpires: now + (body.expires_in ?? 300),
    // Keycloak sends 0 for offline tokens that do not expire; keep such sessions for a day.
    refreshExpires: now + (body.refresh_expires_in || 86_400),
  };
}

/** Swaps the code Keycloak sent back for tokens. */
export function exchangeCode(config: StudioConfig, code: string, verifier: string, fetchImpl: typeof fetch = fetch, now = Math.floor(Date.now() / 1000)): Promise<Session> {
  return tokenRequest(config, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callbackUrl(config) }, fetchImpl, now);
}

/** Gets a fresh access token with the refresh token. */
export function refreshSession(config: StudioConfig, session: Session, fetchImpl: typeof fetch = fetch, now = Math.floor(Date.now() / 1000)): Promise<Session> {
  return tokenRequest(config, { grant_type: 'refresh_token', refresh_token: session.refreshToken }, fetchImpl, now);
}

/** True when the access token has expired or is about to (within 30 seconds). */
export function needsRefresh(session: Session, now = Math.floor(Date.now() / 1000)): boolean {
  return session.accessExpires - 30 <= now;
}
