import Link from 'next/link';
import { TopBar } from '../../../components/TopBar';
import { can } from '../../../lib/access';
import { callApi, whoAmI, type ApiErrorBody } from '../../../server/studio';

export const dynamic = 'force-dynamic';

const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

interface Environment {
  id: string;
  name: string;
  secrets: string[];
  env?: Record<string, unknown>;
  updatedAt: string;
}

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ saved?: string }> }) {
  const { projectId } = await params;
  const { saved } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}`;
  const me = await whoAmI(here);
  const res = await callApi<{ environments: Environment[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(projectId)}/environments`, here);
  const mayEdit = can(me, 'environments.write');

  return (
    <>
      <TopBar me={me} />
      <main>
        <p className="crumbs">
          <Link href="/">Projects</Link> / {projectId}
        </p>
        {saved ? <p className="notice" role="status">Saved environment {saved}.</p> : null}
        <section className="panel">
          <h1>Environments</h1>
          <p className="hint">
            {mayEdit
              ? 'Settings each test run uses: addresses, data and the names of the secrets it needs.'
              : 'Settings each test run uses. Your role can view them but not change them.'}
          </p>
        </section>
        <section className="panel">
          {res.status !== 200 ? (
            <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The environments could not be loaded (HTTP ${res.status}).`}</p>
          ) : (res.body as { environments: Environment[] }).environments.length === 0 ? (
            <p className="hint">This project has no environments yet.</p>
          ) : (
            <ul className="list" aria-label="Environments">
              {(res.body as { environments: Environment[] }).environments.map((e) => (
                <li key={e.id}>
                  <span>
                    <span className="name">{e.name}</span>{' '}
                    <span className="hint">
                      {count(Object.keys(e.env ?? {}).length, 'setting')}, {count(e.secrets.length, 'secret')}
                    </span>
                  </span>
                  {mayEdit ? (
                    <Link className="button quiet" href={`${here}/environments/${encodeURIComponent(e.name)}`}>
                      Edit
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </>
  );
}
