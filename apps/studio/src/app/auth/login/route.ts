import { NextResponse, type NextRequest } from 'next/server';
import { authorizeUrl, createPkce, randomState } from '../../../lib/oidc';
import { LOGIN_COOKIE, safeReturnTo, seal } from '../../../lib/session';
import { cookieOptions, studioConfig } from '../../../server/studio';

/**
 * Starts signing in: remembers a PKCE verifier and state in a short-lived cookie, then sends the browser to Keycloak.
 * With `?provider=<alias>` from CW_STUDIO_SIGN_IN_PROVIDERS, Keycloak passes the sign-in straight to that provider.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const config = studioConfig();
  const provider = request.nextUrl.searchParams.get('provider') ?? undefined;
  if (provider !== undefined && !config.signInProviders.some((p) => p.alias === provider)) {
    const home = new URL('/', config.publicUrl);
    home.searchParams.set('problem', `"${provider.slice(0, 64)}" is not one of the ways to sign in here. Pick one of the buttons below.`);
    return NextResponse.redirect(home);
  }
  const pkce = createPkce();
  const state = randomState();
  const expires = Math.floor(Date.now() / 1000) + 600;
  const returnTo = safeReturnTo(request.nextUrl.searchParams.get('returnTo'));
  const response = NextResponse.redirect(authorizeUrl(config, state, pkce.challenge, provider));
  response.cookies.set(LOGIN_COOKIE, await seal({ state, verifier: pkce.verifier, returnTo }, config.sessionSecret, expires), cookieOptions(expires));
  return response;
}
