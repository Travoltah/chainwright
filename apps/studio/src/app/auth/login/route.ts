import { NextResponse, type NextRequest } from 'next/server';
import { authorizeUrl, createPkce, randomState } from '../../../lib/oidc';
import { LOGIN_COOKIE, safeReturnTo, seal } from '../../../lib/session';
import { cookieOptions, studioConfig } from '../../../server/studio';

/** Starts signing in: remembers a PKCE verifier and state in a short-lived cookie, then sends the browser to Keycloak. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const config = studioConfig();
  const pkce = createPkce();
  const state = randomState();
  const expires = Math.floor(Date.now() / 1000) + 600;
  const returnTo = safeReturnTo(request.nextUrl.searchParams.get('returnTo'));
  const response = NextResponse.redirect(authorizeUrl(config, state, pkce.challenge));
  response.cookies.set(LOGIN_COOKIE, await seal({ state, verifier: pkce.verifier, returnTo }, config.sessionSecret, expires), cookieOptions(expires));
  return response;
}
