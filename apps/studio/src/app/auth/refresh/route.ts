import { NextResponse, type NextRequest } from 'next/server';
import { refreshSession } from '../../../lib/oidc';
import { safeReturnTo, seal, SESSION_COOKIE, unseal, type Session } from '../../../lib/session';
import { cookieOptions, studioConfig } from '../../../server/studio';

/** Renews the access token with the refresh token, then goes back to the page; signs in again when that fails. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const config = studioConfig();
  const returnTo = safeReturnTo(request.nextUrl.searchParams.get('returnTo'));
  const session = await unseal<Session>(request.cookies.get(SESSION_COOKIE)?.value, config.sessionSecret);
  if (session) {
    try {
      const fresh = await refreshSession(config, session);
      const response = NextResponse.redirect(`${config.publicUrl}${returnTo}`);
      response.cookies.set(SESSION_COOKIE, await seal(fresh, config.sessionSecret, fresh.refreshExpires), cookieOptions(fresh.refreshExpires));
      return response;
    } catch {
      // The refresh token expired or was revoked: sign in again below.
    }
  }
  const response = NextResponse.redirect(`${config.publicUrl}/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
