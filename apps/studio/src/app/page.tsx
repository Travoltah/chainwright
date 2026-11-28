import Link from 'next/link';
import { TopBar } from '../components/TopBar';
import { callApi, currentSession, whoAmI } from '../server/studio';

export const dynamic = 'force-dynamic';

interface Project {
  id: string;
  slug: string;
  name: string;
}

export default async function Home({ searchParams }: { searchParams: Promise<{ problem?: string }> }) {
  const { problem } = await searchParams;
  const session = await currentSession();
  if (!session) {
    return (
      <>
        <TopBar />
        <main>
          {problem ? <p className="problem" role="alert">{problem}</p> : null}
          <section className="panel">
            <h1>Sign in to Chainwright</h1>
            <p className="hint">Use your company account. What you can change depends on your role: Viewer, Runner, Author, Admin or Owner.</p>
            <p>
              <a className="button" href="/auth/login">
                Sign in
              </a>
            </p>
          </section>
        </main>
      </>
    );
  }

  const me = await whoAmI('/');
  const projects = await callApi<{ projects: Project[] }>('/v1/projects', '/');
  return (
    <>
      <TopBar me={me} />
      <main>
        {problem ? <p className="problem" role="alert">{problem}</p> : null}
        <section className="panel">
          <h1>Projects</h1>
          <p className="hint">Choose a project to see its environments.</p>
        </section>
        <section className="panel">
          {projects.status !== 200 ? (
            <p className="problem">The projects could not be loaded (HTTP {projects.status}).</p>
          ) : projects.body.projects.length === 0 ? (
            <p className="hint">There are no projects yet. An admin creates them through the API for now.</p>
          ) : (
            <ul className="list">
              {projects.body.projects.map((p) => (
                <li key={p.id}>
                  <span>
                    <span className="name">{p.name}</span> <span className="hint">{p.slug}</span>
                  </span>
                  <Link href={`/projects/${encodeURIComponent(p.slug)}`}>Environments</Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </>
  );
}
