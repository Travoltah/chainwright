import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { can } from '../../../../lib/access';
import type { DataSetSummary } from '../../../../lib/data-sets';
import { count, formatDate } from '../../../../lib/format';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

/** The project's data sets and pools (build plan 11.5, ADR 0047). */
export default async function DataSetsPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ deleted?: string }> }) {
  const { projectId } = await params;
  const { deleted } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/data`;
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

  const res = await callApi<{ dataSets: DataSetSummary[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/data-sets`, here);
  const dataSets = res.status === 200 ? (res.body as { dataSets: DataSetSummary[] }).dataSets : undefined;
  const mayEdit = can(me, 'dataSets.write');
  const base = `/projects/${encodeURIComponent(project.slug)}`;

  return (
    <Shell me={me} project={project} current="data">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / Test data
      </p>
      {deleted ? (
        <p className="notice" role="status">
          Deleted data set {deleted}.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Test data</h1>
          <p>
            Rows that tests run with. A flow with <code>data: {'{ set: name }'}</code> runs once per row; one with <code>data: {'{ pool: name }'}</code> leases
            one row at a time, so two tests never use the same account at once.
          </p>
        </div>
        {mayEdit ? (
          <div className="actions">
            <Link className="btn primary" href={`${base}/data/new`}>
              New data set
            </Link>
          </div>
        ) : null}
      </div>
      <section className="card">
        {!dataSets ? (
          <p className="problem">{(res.body as ApiErrorBody).error?.message ?? `The data sets could not be loaded (HTTP ${res.status}).`}</p>
        ) : dataSets.length === 0 ? (
          <div className="empty">
            <b>No data sets yet</b>
            <span>{mayEdit ? 'Add one, such as the agent accounts your tests sign in with.' : 'An Author adds data sets for this project.'}</span>
          </div>
        ) : (
          <div className="tblwrap">
            <table aria-label="Data sets">
              <thead>
                <tr>
                  <th>Data set</th>
                  <th>Rows</th>
                  <th>Columns</th>
                  <th>Leased now</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {dataSets.map((d) => (
                  <tr key={d.id}>
                    <td>
                      <Link className="name mono" href={`${base}/data/${encodeURIComponent(d.name)}`}>
                        {d.name}
                      </Link>
                    </td>
                    <td className="num">{d.rowCount}</td>
                    <td className="hint mono">{d.columns.join(', ')}</td>
                    <td className="num">{d.leased > 0 ? <span className="pill warn">{count(d.leased, 'row')}</span> : '–'}</td>
                    <td className="hint">{formatDate(d.updatedAt)}</td>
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
