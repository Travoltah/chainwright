import Link from 'next/link';
import { redirect } from 'next/navigation';
import { TopBar } from '../../../../../components/TopBar';
import { can, notAllowed } from '../../../../../lib/access';
import { callApi, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

interface Environment {
  name: string;
  env?: Record<string, unknown>;
  data?: Record<string, unknown>;
  databases?: Record<string, unknown>;
  web?: Record<string, unknown>;
  secrets: string[];
}

/** Saves the environment through the API, which checks the role again. */
async function save(formData: FormData): Promise<void> {
  'use server';
  const projectId = String(formData.get('projectId'));
  const name = String(formData.get('name'));
  const back = `/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(name)}`;
  let body: unknown;
  try {
    body = JSON.parse(String(formData.get('content')));
  } catch {
    redirect(`${back}?problem=${encodeURIComponent('That is not valid JSON. Check for a missing comma or quote.')}`);
  }
  const res = await callApi<ApiErrorBody>(`/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(name)}`, back, { method: 'PUT', body });
  if (res.status >= 300) redirect(`${back}?problem=${encodeURIComponent(res.body.error?.message ?? `The API answered ${res.status}.`)}`);
  redirect(`/projects/${encodeURIComponent(projectId)}?saved=${encodeURIComponent(name)}`);
}

export default async function EditEnvironment({ params, searchParams }: { params: Promise<{ projectId: string; name: string }>; searchParams: Promise<{ problem?: string }> }) {
  const { projectId, name } = await params;
  const { problem } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(name)}`;
  const me = await whoAmI(here);
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={`/projects/${encodeURIComponent(projectId)}`}>{projectId}</Link> / {name}
    </p>
  );

  if (!can(me, 'environments.write')) {
    return (
      <>
        <TopBar me={me} />
        <main>
          {crumbs}
          <p className="problem" role="alert">{notAllowed(me, 'change environments')}</p>
        </main>
      </>
    );
  }

  const res = await callApi<Environment | ApiErrorBody>(`/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(name)}`, here);
  if (res.status !== 200) {
    return (
      <>
        <TopBar me={me} />
        <main>
          {crumbs}
          <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The environment could not be loaded (HTTP ${res.status}).`}</p>
        </main>
      </>
    );
  }
  const e = res.body as Environment;
  const content = JSON.stringify({ env: e.env ?? {}, data: e.data, databases: e.databases, web: e.web, secrets: e.secrets }, null, 2);

  return (
    <>
      <TopBar me={me} />
      <main>
        {crumbs}
        {problem ? <p className="problem" role="alert">{problem}</p> : null}
        <section className="panel">
          <h1>Edit {name}</h1>
          <p className="hint">Sections: env (addresses and settings), data, databases, web, and secrets (names only, never values).</p>
        </section>
        <form className="panel" action={save}>
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="name" value={name} />
          <label htmlFor="content" className="hint">
            Environment as JSON
          </label>
          <textarea id="content" name="content" defaultValue={content} spellCheck={false} />
          <div className="row">
            <button type="submit">Save</button>
            <Link className="button quiet" href={`/projects/${encodeURIComponent(projectId)}`}>
              Cancel
            </Link>
          </div>
        </form>
      </main>
    </>
  );
}
