import { NextResponse, type NextRequest } from 'next/server';
import { endKeycloakSession } from '../../../lib/oidc';
import { SESSION_COOKIE, unseal, type Session } from '../../../lib/session';
import { studioConfig } from '../../../server/studio';

/**
 * Forgets the session and ends it in Keycloak too, then goes to the sign-in page. A form POST, so a link on another
 * site cannot sign you out.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const config = studioConfig();
  const session = await unseal<Session>(request.cookies.get(SESSION_COOKIE)?.value, config.sessionSecret);
  if (session) await endKeycloakSession(config, session);
  const response = NextResponse.redirect(`${config.publicUrl}/`, 303);
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
