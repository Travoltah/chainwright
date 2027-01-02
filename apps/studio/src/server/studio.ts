/**
 * Server-side helpers for pages and route handlers: settings, the session cookie and calls to the API with the
 * signed-in person's access token. Never imported by client components.
 */
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { Me } from '../lib/access';
import type { JiraView } from '../lib/jira';
import type { NotificationsView } from '../lib/notifications';
import type { PersonView } from '../lib/people';
import type { RepositoryView } from '../lib/repository';
import { loadStudioConfig, type StudioConfig } from '../lib/config';
import { needsRefresh, refreshSession } from '../lib/oidc';
import type { NextRequest, NextResponse } from 'next/server';
import { seal, SESSION_COOKIE, unseal, type Session } from '../lib/session';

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

/**
 * Who is signed in and what they may do, from GET /v1/me: inside `project` when given, where a person may have a role
 * of their own (ADR 0067). A project the API does not show them falls back to their usual role, so the page can say
 * the project was not found.
 */
export async function whoAmI(returnTo: string, project?: string): Promise<Me> {
  if (project !== undefined) {
    const inProject = await callApi<Me | ApiErrorBody>(`/v1/me?project=${encodeURIComponent(project)}`, returnTo);
    if (inProject.status === 200) return inProject.body as Me;
    if (inProject.status !== 404) throw new Error((inProject.body as ApiErrorBody).error?.message ?? `The API answered ${inProject.status}.`);
  }
  const res = await callApi<Me | ApiErrorBody>('/v1/me', returnTo);
  if (res.status !== 200) throw new Error((res.body as ApiErrorBody).error?.message ?? `The API answered ${res.status}.`);
  return res.body as Me;
}

/** The people a project gives a role of their own; empty when they cannot be read. */
export async function loadPeople(project: string, returnTo: string): Promise<PersonView[]> {
  const res = await callApi<{ people: PersonView[] }>(`/v1/projects/${encodeURIComponent(project)}/people`, returnTo);
  return res.status === 200 ? res.body.people : [];
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  flowsPath: string;
  /** The Git repository (GitHub, GitLab or Bitbucket) the flows come from, or null when they come from flowsPath (ADR 0030). */
  repository: RepositoryView | null;
  createdAt: string;
  updatedAt: string;
}

/** The names of a project's environments, for choosing where to run; empty when they cannot be read. */
export async function environmentNames(project: string, returnTo: string): Promise<string[]> {
  const res = await callApi<{ environments: { name: string }[] }>(`/v1/projects/${encodeURIComponent(project)}/environments`, returnTo);
  return res.status === 200 ? res.body.environments.map((e) => e.name) : [];
}

/** Where a project's failed runs file Jira issues, or null when it is not linked (or cannot be read). */
export async function loadJira(project: string, returnTo: string): Promise<JiraView | null> {
  const res = await callApi<JiraView>(`/v1/projects/${encodeURIComponent(project)}/jira`, returnTo);
  return res.status === 200 ? res.body : null;
}

/** A project's notification channels and rules, or null when it has none (or they cannot be read). */
export async function loadNotifications(project: string, returnTo: string): Promise<NotificationsView | null> {
  const res = await callApi<NotificationsView>(`/v1/projects/${encodeURIComponent(project)}/notifications`, returnTo);
  return res.status === 200 ? res.body : null;
}

/** The project a page is about, or the API's plain message when it cannot be read (missing, or outside your access). */
export async function loadProject(ref: string, returnTo: string): Promise<{ project?: Project; problem?: string }> {
  const res = await callApi<Project | ApiErrorBody>(`/v1/projects/${encodeURIComponent(ref)}`, returnTo);
  if (res.status === 200) return { project: res.body as Project };
  return { problem: (res.body as ApiErrorBody).error?.message ?? `The project could not be loaded (HTTP ${res.status}).` };
}

/**
 * The session for a route handler (streams, downloads), renewed when its access token has expired. Pass the response
 * to `keep` so a renewed session is saved in the cookie.
 */
export async function routeSession(request: NextRequest): Promise<{ session?: Session; keep: (response: NextResponse) => Promise<NextResponse> }> {
  const config = studioConfig();
  const current = await unseal<Session>(request.cookies.get(SESSION_COOKIE)?.value, config.sessionSecret);
  const unchanged = async (response: NextResponse) => response;
  if (!current) return { keep: unchanged };
  if (!needsRefresh(current)) return { session: current, keep: unchanged };
  try {
    const fresh = await refreshSession(config, current);
    return {
      session: fresh,
      keep: async (response) => {
        response.cookies.set(SESSION_COOKIE, await seal(fresh, config.sessionSecret, fresh.refreshExpires), cookieOptions(fresh.refreshExpires));
        return response;
      },
    };
  } catch {
    return { keep: unchanged };
  }
}
