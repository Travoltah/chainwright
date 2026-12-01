/**
 * Server-side helpers for pages and route handlers: settings, the session cookie and calls to the API with the
 * signed-in person's access token. Never imported by client components.
 */
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { Me } from '../lib/access';
import { loadStudioConfig, type StudioConfig } from '../lib/config';
import { needsRefresh } from '../lib/oidc';
import { SESSION_COOKIE, unseal, type Session } from '../lib/session';

let cached: StudioConfig | undefined;

export function studioConfig(): StudioConfig {
  cached ??= loadStudioConfig(process.env);
  return cached;
}

/** Cookie options: httpOnly always; Secure when the studio is served over https. */
export function cookieOptions(expires: number) {
  return { httpOnly: true, sameSite: 'lax' as const, secure: studioConfig().publicUrl.startsWith('https://'), path: '/', expires: new Date(expires * 1000) };
}

export async function currentSession(): Promise<Session | undefined> {
  const jar = await cookies();
  return unseal<Session>(jar.get(SESSION_COOKIE)?.value, studioConfig().sessionSecret);
}

export interface ApiResult<T> {
  status: number;
  body: T;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

/**
 * Calls the API as the signed-in person. Without a session it sends them to sign in; with an expired access token
 * it sends them through /auth/refresh and back to `returnTo`.
 */
export async function callApi<T>(path: string, returnTo: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResult<T>> {
  const session = await currentSession();
  if (!session) redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  if (needsRefresh(session)) redirect(`/auth/refresh?returnTo=${encodeURIComponent(returnTo)}`);
  let res: Response;
  try {
    res = await fetch(`${studioConfig().apiUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${session.accessToken}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      cache: 'no-store',
    });
  } catch {
    throw new Error(`The studio cannot reach the Chainwright API at ${studioConfig().apiUrl}. Check that it is running and CW_STUDIO_API_URL is right.`);
  }
  if (res.status === 401) redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  const body = (res.status === 204 ? {} : await res.json().catch(() => ({}))) as T;
  return { status: res.status, body };
}

/** Who is signed in and what they may do, from GET /v1/me. */
export async function whoAmI(returnTo: string): Promise<Me> {
  const res = await callApi<Me | ApiErrorBody>('/v1/me', returnTo);
  if (res.status !== 200) throw new Error((res.body as ApiErrorBody).error?.message ?? `The API answered ${res.status}.`);
  return res.body as Me;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  flowsPath: string;
  createdAt: string;
  updatedAt: string;
}

/** The project a page is about, or the API's plain message when it cannot be read (missing, or outside your access). */
export async function loadProject(ref: string, returnTo: string): Promise<{ project?: Project; problem?: string }> {
  const res = await callApi<Project | ApiErrorBody>(`/v1/projects/${encodeURIComponent(ref)}`, returnTo);
  if (res.status === 200) return { project: res.body as Project };
  return { problem: (res.body as ApiErrorBody).error?.message ?? `The project could not be loaded (HTTP ${res.status}).` };
}
