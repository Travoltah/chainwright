import Link from 'next/link';
import { Shell } from '../../../../../components/Shell';
import { DataSetEditor, DeleteDataSetForm, ReleaseLeaseForm } from '../../../../../components/forms';
import { can } from '../../../../../lib/access';
import { heldFor, leaseState, rowsAsCsv, showCell, type DataSetView, type PoolLeaseView } from '../../../../../lib/data-sets';
import { count, formatDate } from '../../../../../lib/format';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

/** One data set: its rows, and the rows runs hold now when flows use it as a pool (build plan 11.5). */
export default async function DataSetPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; name: string }>;
  searchParams: Promise<{ saved?: string; released?: string }>;
}) {
  const { projectId, name } = await params;
  const { saved, released } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/data/${encodeURIComponent(name)}`;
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
  const api = `/v1${base}/data-sets/${encodeURIComponent(name)}`;
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / <Link href={`${base}/data`}>Test data</Link> / {name}
    </p>
  );
  const [res, leasesRes] = await Promise.all([callApi<DataSetView | ApiErrorBody>(api, here), callApi<{ leases: PoolLeaseView[] } | ApiErrorBody>(`${api}/leases`, here)]);
  if (res.status !== 200) {
    return (
      <Shell me={me} project={project} current="data">
        {crumbs}
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The data set could not be loaded (HTTP ${res.status}).`}
        </p>
      </Shell>
    );
  }
  const set = res.body as DataSetView;
  const leases = leasesRes.status === 200 ? (leasesRes.body as { leases: PoolLeaseView[] }).leases : undefined;
  const mayEdit = can(me, 'dataSets.write');

  return (
    <Shell me={me} project={project} current="data">
      {crumbs}
      {saved ? (
        <p className="notice" role="status">
          {saved === 'created' ? `Created data set ${name}.` : `Saved the rows of ${name}.`}
        </p>
      ) : null}
      {released ? (
        <p className="notice" role="status">
          Released {released}. The next run that needs a row may take it.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1 className="mono">{name}</h1>
          <p>
            {count(set.rowCount, 'row')}, updated {formatDate(set.updatedAt)}. Use it with <code>data: {`{ set: ${name} }`}</code>, or with{' '}
            <code>data: {`{ pool: ${name} }`}</code> to lease one row per run.
          </p>
        </div>
      </div>

      <section className="card" aria-labelledby="leases-h">
        <h2 id="leases-h">Leased now</h2>
        {!leases ? (
          <p className="problem">{(leasesRes.body as ApiErrorBody).error?.message ?? `The leases could not be loaded (HTTP ${leasesRes.status}).`}</p>
        ) : leases.length === 0 ? (
          <p className="hint">No run holds a row of {name} now. Flows that use it as a pool lease a row while they run and release it after their cleanup steps.</p>
        ) : (
          <div className="tblwrap">
            <table aria-label="Leases">
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Held by</th>
                  <th>Since</th>
                  <th>State</th>
                  {mayEdit ? <th></th> : null}
                </tr>
              </thead>
              <tbody>
                {leases.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <b>{l.rowLabel}</b> <span className="hint mono">{l.rowKey}</span>
                    </td>
                    <td>
                      <Link className="mono" href={`${base}/runs/${encodeURIComponent(l.runId)}`}>
                        run {l.runId.slice(0, 8)}
                      </Link>{' '}
                      <span className="hint mono">{l.flowFile}</span>
                    </td>
                    <td className="hint" title={formatDate(l.leasedAt)}>
                      {heldFor(l.leasedAt)}
                    </td>
                    <td className="hint">
                      <span className={`pill ${l.expired ? 'muted' : 'warn'}`}>{l.expired ? 'Expired' : 'Held'}</span> {leaseState(l)}
                    </td>
                    {mayEdit ? (
                      <td>
                        <ReleaseLeaseForm project={project.slug} name={name} lease={l.id} row={l.rowLabel} />
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-labelledby="rows-h">
        <h2 id="rows-h">Rows</h2>
        {set.secrets.length > 0 ? (
          <p className="hint">
            Cells written as <code>secret:&lt;name&gt;</code> are read from the secret store when a test runs: {set.secrets.join(', ')}.
          </p>
        ) : null}
        <div className="tblwrap">
          <table aria-label="Rows">
            <thead>
              <tr>
                <th>#</th>
                {set.columns.map((c) => (
                  <th key={c} className="mono">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {set.rows.map((row, i) => (
                <tr key={i}>
                  <td className="num">{i + 1}</td>
                  {set.columns.map((c) => (
                    <td key={c} className="mono">
                      {showCell(row[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {mayEdit ? (
        <>
          <DataSetEditor project={project.slug} mode="edit" start={{ name, format: 'csv', content: rowsAsCsv(set.columns, set.rows) }} />
          <DeleteDataSetForm project={project.slug} name={name} />
        </>
      ) : (
        <p className="hint">Your role can view this data set but not change it.</p>
      )}
    </Shell>
  );
}
