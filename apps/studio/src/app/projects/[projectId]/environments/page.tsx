import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { can } from '../../../../lib/access';
import { count, formatDate } from '../../../../lib/format';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

interface Environment {
  id: string;
  name: string;
  env?: Record<string, unknown>;
  data?: Record<string, unknown>;
  databases?: Record<string, unknown>;
  web?: Record<string, unknown>;
  secrets: string[];
  updatedAt: string;
}

function extras(e: Environment): string {
  const parts = [
    e.data && Object.keys(e.data).length > 0 ? 'test data' : '',
    e.databases && Object.keys(e.databases).length > 0 ? count(Object.keys(e.databases).length, 'database') : '',
    e.web && Object.keys(e.web).length > 0 ? 'web settings' : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : '–';
}

export default async function EnvironmentsPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ deleted?: string }> }) {
  const { projectId } = await params;
  const { deleted } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/environments`;
  const me = await whoAmI(here, projectId);
  const { project, problem } = await loadProject(projectId, here);
  if (!project) {
    return (
      <Shell me={me} current="projects">
        <p className="crumbs">
          <Link href="/">Projects</Link>
        </p>
        <p className="problem" role="alert">
          {problem}
        </p>
      </Shell>
    );
  }

  const res = await callApi<{ environments: Environment[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/environments`, here);
  const environments = res.status === 200 ? (res.body as { environments: Environment[] }).environments : undefined;
  const mayEdit = can(me, 'environments.write');
  const base = `/projects/${encodeURIComponent(project.slug)}`;

  return (
    <Shell me={me} project={project} current="environments">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / Environments
      </p>
      {deleted ? (
        <p className="notice" role="status">
          Deleted environment {deleted}.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Environments</h1>
          <p>Where this project&apos;s tests run: addresses, test data, databases and the names of the secrets they need.</p>
        </div>
        {mayEdit ? (
          <div className="actions">
            <Link className="btn primary" href={`${base}/environments/new`}>
              New environment
            </Link>
          </div>
        ) : null}
      </div>
      <section className="card">
        {!environments ? (
          <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The environments could not be loaded (HTTP ${res.status}).`}</p>
        ) : environments.length === 0 ? (
          <div className="empty">
            <b>No environments yet</b>
            <span>{mayEdit ? 'Add one, such as staging, with the addresses your tests use.' : 'An admin adds environments for this project.'}</span>
          </div>
        ) : (
          <div className="tblwrap">
            <table aria-label="Environments">
              <thead>
                <tr>
                  <th>Environment</th>
                  <th>Settings</th>
                  <th>Secrets</th>
                  <th>Also has</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {environments.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <Link className="name mono" href={`${base}/environments/${encodeURIComponent(e.name)}`}>
                        {e.name}
                      </Link>
                    </td>
                    <td className="num">{Object.keys(e.env ?? {}).length}</td>
                    <td className="num">{e.secrets.length}</td>
                    <td className="hint">{extras(e)}</td>
                    <td className="hint">{formatDate(e.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Shell>
  );
}
