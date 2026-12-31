import Link from 'next/link';
import { Fragment } from 'react';
import { Shell } from '../../../../../components/Shell';
import { DeleteEnvironmentForm, EnvironmentEditor } from '../../../../../components/forms';
import { can } from '../../../../../lib/access';
import { formatDate } from '../../../../../lib/format';
import { formFromEnvironment, type EnvironmentView } from '../../../../../lib/forms';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

function show(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export default async function EnvironmentPage({ params, searchParams }: { params: Promise<{ projectId: string; name: string }>; searchParams: Promise<{ saved?: string }> }) {
  const { projectId, name } = await params;
  const { saved } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(name)}`;
  const me = await whoAmI(here, projectId);
  const { project, problem } = await loadProject(projectId, here);
  if (!project) {
    return (
      <Shell me={me} current="projects">
        <p className="problem" role="alert">
          {problem}
        </p>
      </Shell>
    );
  }
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / <Link href={`${base}/environments`}>Environments</Link> / {name}
    </p>
  );
  const res = await callApi<(EnvironmentView & { updatedAt: string }) | ApiErrorBody>(`/v1${base}/environments/${encodeURIComponent(name)}`, here);
  if (res.status !== 200) {
    return (
      <Shell me={me} project={project} current="environments">
        {crumbs}
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The environment could not be loaded (HTTP ${res.status}).`}
        </p>
      </Shell>
    );
  }
  const env = res.body as EnvironmentView & { updatedAt: string };
  const mayEdit = can(me, 'environments.write');
  const form = formFromEnvironment(env);

  return (
    <Shell me={me} project={project} current="environments">
      {crumbs}
      {saved ? (
        <p className="notice" role="status">
          {saved === 'created' ? `Created environment ${name}.` : `Saved environment ${name}.`}
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1 className="mono">{name}</h1>
          <p>Updated {formatDate(env.updatedAt)}.</p>
        </div>
      </div>
      {mayEdit ? (
        <>
          <EnvironmentEditor project={project.slug} mode="edit" start={form} />
          <DeleteEnvironmentForm project={project.slug} name={name} />
        </>
      ) : (
        <>
          <p className="hint">Your role can view this environment but not change it.</p>
          <section className="card" aria-labelledby="settings-h">
            <h2 id="settings-h">Settings</h2>
            {form.settings.length === 0 ? (
              <p className="hint">No settings.</p>
            ) : (
              <dl className="kv">
                {form.settings.map((s) => (
                  <Fragment key={s.key}>
                    <dt className="mono">{s.key}</dt>
                    <dd className="mono">{show(s.kind === 'json' ? JSON.parse(s.value) : s.value)}</dd>
                  </Fragment>
                ))}
              </dl>
            )}
          </section>
          <section className="card" aria-labelledby="secrets-h">
            <h2 id="secrets-h">Secrets</h2>
            {form.secrets.length === 0 ? (
              <p className="hint">This environment needs no secrets.</p>
            ) : (
              <p className="chips">
                {form.secrets.map((s) => (
                  <span key={s} className="pill muted mono">
                    {s}
                  </span>
                ))}
              </p>
            )}
            <p className="hint">Names only. The values are kept in the secret store, never in Chainwright.</p>
          </section>
          {form.advanced ? (
            <section className="card" aria-labelledby="adv-h">
              <h2 id="adv-h">Test data, databases, web and USSD settings</h2>
              <pre className="code">{form.advanced}</pre>
            </section>
          ) : null}
        </>
      )}
    </Shell>
  );
}
