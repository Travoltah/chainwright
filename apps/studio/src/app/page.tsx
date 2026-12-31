import Link from 'next/link';
import { Shell } from '../components/Shell';
import { can } from '../lib/access';
import { formatDate } from '../lib/format';
import { callApi, currentSession, studioConfig, whoAmI, type ApiErrorBody, type Project } from '../server/studio';

export const dynamic = 'force-dynamic';

function SignIn({ problem }: { problem?: string | undefined }) {
  const providers = studioConfig().signInProviders;
  return (
    <main className="work signin">
      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
      <section className="card">
        <p className="eyebrow">Chainwright Studio</p>
        <h1>Sign in</h1>
        <p className="hint">Use your company account. What you can change depends on your role: Viewer, Runner, Author, Admin or Owner.</p>
        <p className="signin-ways">
          {providers.map((p) => (
            <a key={p.alias} className="btn primary" href={`/auth/login?provider=${encodeURIComponent(p.alias)}`} data-provider={p.alias}>
              Sign in with {p.name}
            </a>
          ))}
          <a className={providers.length > 0 ? 'btn' : 'btn primary'} href="/auth/login">
            {providers.length > 0 ? 'Sign in with a Chainwright account' : 'Sign in'}
          </a>
        </p>
      </section>
    </main>
  );
}

export default async function Home({ searchParams }: { searchParams: Promise<{ problem?: string; deleted?: string }> }) {
  const { problem, deleted } = await searchParams;
  if (!(await currentSession())) return <SignIn problem={problem} />;

  const me = await whoAmI('/');
  const res = await callApi<{ projects: Project[] } | ApiErrorBody>('/v1/projects', '/');
  const projects = res.status === 200 ? (res.body as { projects: Project[] }).projects : undefined;
  const mayCreate = can(me, 'projects.create');

  return (
    <Shell me={me} current="projects">
      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
      {deleted ? (
        <p className="notice" role="status">
          Deleted project {deleted}.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1>Projects</h1>
          <p>Each project has its tests, the environments they run against, and their runs.</p>
        </div>
        {mayCreate ? (
          <div className="actions">
            <Link className="btn primary" href="/projects/new">
              New project
            </Link>
          </div>
        ) : null}
      </div>
      <section className="card">
        {!projects ? (
          <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The projects could not be loaded (HTTP ${res.status}).`}</p>
        ) : projects.length === 0 ? (
          <div className="empty">
            <b>No projects yet</b>
            <span>{mayCreate ? 'Create the first one to start adding environments and tests.' : 'An admin creates projects. Ask one to add yours.'}</span>
          </div>
        ) : (
          <div className="tblwrap">
            <table>
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Tests folder</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link className="name" href={`/projects/${encodeURIComponent(p.slug)}/tests`}>
                        {p.name}
                      </Link>{' '}
                      <span className="hint mono">{p.slug}</span>
                    </td>
                    <td className="mono wrap-any">{p.flowsPath}</td>
                    <td className="hint">{formatDate(p.updatedAt)}</td>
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
