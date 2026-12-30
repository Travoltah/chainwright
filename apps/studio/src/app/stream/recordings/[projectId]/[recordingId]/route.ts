import { NextResponse, type NextRequest } from 'next/server';
import { routeSession, studioConfig } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

const plain = (status: number, message: string) => new NextResponse(message, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/**
 * A recording's pictures and recorded actions (GET /v1/projects/:projectId/recordings/:recordingId/events, build plan
 * 17.2b), passed through with the signed-in person's token. The page follows it with EventSource.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ projectId: string; recordingId: string }> }): Promise<NextResponse> {
  const { projectId, recordingId } = await params;
  const { session, keep } = await routeSession(request);
  if (!session) return plain(401, 'Your sign-in has ended. Reload the page to sign in again.');
  let upstream: Response;
  try {
    upstream = await fetch(`${studioConfig().apiUrl}/v1/projects/${encodeURIComponent(projectId)}/recordings/${encodeURIComponent(recordingId)}/events`, {
      headers: { authorization: `Bearer ${session.accessToken}`, accept: 'text/event-stream' },
      signal: request.signal,
      cache: 'no-store',
    });
  } catch {
    return plain(502, 'The studio cannot reach the Chainwright API for the recording. Reload the page to try again.');
  }
  if (!upstream.ok || !upstream.body) return plain(upstream.status, await upstream.text());
  return keep(
    new NextResponse(upstream.body, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
    }),
  );
}
