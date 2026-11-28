import { NextResponse, type NextRequest } from 'next/server';
import { exchangeCode, SignInError } from '../../../lib/oidc';
import { LOGIN_COOKIE, seal, SESSION_COOKIE, unseal, type LoginState } from '../../../lib/session';
import { cookieOptions, studioConfig } from '../../../server/studio';

/** Keycloak sends the browser back here with a code; the studio swaps it for tokens and keeps them in the session cookie. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const config = studioConfig();
  const params = request.nextUrl.searchParams;
  const problem = (message: string): NextResponse => {
    const response = NextResponse.redirect(`${config.publicUrl}/?problem=${encodeURIComponent(message)}`);
    response.cookies.delete(LOGIN_COOKIE);
    return response;
  };

  const login = await unseal<LoginState>(request.cookies.get(LOGIN_COOKIE)?.value, config.sessionSecret);
  if (params.get('error')) return problem(`Keycloak did not sign you in (${params.get('error_description') ?? params.get('error')}).`);
  if (!login) return problem('The sign-in took too long or started in another browser. Sign in again.');
  if (params.get('state') !== login.state) return problem('The sign-in answer did not match this browser. Sign in again.');
  const code = params.get('code');
  if (!code) return problem('Keycloak sent no sign-in code. Sign in again.');

  try {
    const session = await exchangeCode(config, code, login.verifier);
    const response = NextResponse.redirect(`${config.publicUrl}${login.returnTo}`);
    response.cookies.set(SESSION_COOKIE, await seal(session, config.sessionSecret, session.refreshExpires), cookieOptions(session.refreshExpires));
    response.cookies.delete(LOGIN_COOKIE);
    return response;
  } catch (e) {
    return problem(e instanceof SignInError ? e.message : 'The sign-in failed. Sign in again.');
  }
}
