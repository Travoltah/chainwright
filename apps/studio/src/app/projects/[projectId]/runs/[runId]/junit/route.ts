import { NextResponse, type NextRequest } from 'next/server';
import { routeSession, studioConfig } from '../../../../../../server/studio';

export const dynamic = 'force-dynamic';

/** Downloads a finished run's JUnit report (GET /v1/runs/:runId/junit) as the signed-in person. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ runId: string }> }): Promise<NextResponse> {
  const { runId } = await params;
  const { session, keep } = await routeSession(request);
  if (!session) return NextResponse.redirect(new URL(`/auth/login?returnTo=${encodeURIComponent(request.nextUrl.pathname)}`, studioConfig().publicUrl));
  let res: Response;
  try {
    res = await fetch(`${studioConfig().apiUrl}/v1/runs/${encodeURIComponent(runId)}/junit`, { headers: { authorization: `Bearer ${session.accessToken}` }, cache: 'no-store' });
  } catch {
    return new NextResponse('The studio cannot reach the Chainwright API. Try again shortly.', { status: 502 });
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    return new NextResponse(body.error?.message ?? `The report could not be downloaded (HTTP ${res.status}).`, { status: res.status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  return keep(
    new NextResponse(await res.text(), {
      headers: { 'content-type': 'application/xml; charset=utf-8', 'content-disposition': `attachment; filename="chainwright-run-${runId.slice(0, 8)}.junit.xml"` },
    }),
  );
}
