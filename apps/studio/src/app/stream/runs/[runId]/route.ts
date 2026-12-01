import { NextResponse, type NextRequest } from 'next/server';
import { routeSession, studioConfig } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

const plain = (status: number, message: string) => new NextResponse(message, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/**
 * The live events of a run (GET /v1/runs/:runId/events), passed through with the signed-in person's token. The
 * browser follows it with EventSource and the session cookie; the token never reaches the page.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ runId: string }> }): Promise<NextResponse> {
  const { runId } = await params;
  const { session, keep } = await routeSession(request);
  if (!session) return plain(401, 'Your sign-in has ended. Reload the page to sign in again.');

  const headers: Record<string, string> = { authorization: `Bearer ${session.accessToken}`, accept: 'text/event-stream' };
  const last = request.headers.get('last-event-id');
  if (last) headers['last-event-id'] = last;
  let upstream: Response;
  try {
    upstream = await fetch(`${studioConfig().apiUrl}/v1/runs/${encodeURIComponent(runId)}/events`, { headers, signal: request.signal, cache: 'no-store' });
  } catch {
    return plain(502, 'The studio cannot reach the Chainwright API for live updates. Reload the page to try again.');
  }
  if (!upstream.ok || !upstream.body) return plain(upstream.status, await upstream.text());
  return keep(
    new NextResponse(upstream.body, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
    }),
  );
}
