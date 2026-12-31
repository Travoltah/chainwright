import Link from 'next/link';
import { Shell } from '../../../components/Shell';
import { can } from '../../../lib/access';
import { byFolder, failureLine, flowStatus, headline, percent, rateTone, testHref, timeline, windowFrom, WINDOWS, type Dashboard } from '../../../lib/dashboard';
import { count, formatDate } from '../../../lib/format';
import { runStatus, runTitle } from '../../../lib/runs';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../server/studio';

export const dynamic = 'force-dynamic';

/** The project's home: recent runs, pass rate by business process and the tests failing now (build plan 4.7). */
export default async function DashboardPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ created?: string; days?: string }> }) {
  const { projectId } = await params;
  const { created, days: daysParam } = await searchParams;
  const days = windowFrom(daysParam);
  const here = `/projects/${encodeURIComponent(projectId)}${daysParam ? `?days=${days}` : ''}`;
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

  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const res = await callApi<Dashboard | ApiErrorBody>(`/v1${base}/dashboard?days=${days}`, here);
  const d = res.status === 200 ? (res.body as Dashboard) : undefined;
  const h = d ? headline(d) : undefined;

  return (
    <Shell me={me} project={project} current="dashboard">
      <p className="crumbs">
        <Link href="/">Projects</Link> / {project.name}
      </p>
      {created ? (
        <p className="notice" role="status">
          Created project {project.name}. <Link href={`${base}/environments/new`}>Add an environment</Link> next, so its tests have somewhere to run.
        </p>
      ) : null}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Dashboard</h1>
          <p>
            How this project&apos;s tests have done in the last {count(days, 'day')}: each business process&apos;s pass rate, what is failing now, and the latest runs.{' '}
            <Link href={`${base}/trends`}>Trends</Link> has the pass rate by day over longer periods and the flaky tests.
          </p>
        </div>
        <nav className="seg" aria-label="Period">
          {WINDOWS.map((w) => (
            <Link key={w} href={`${base}?days=${w}`} aria-current={w === days ? 'true' : undefined}>
              {w} days
            </Link>
          ))}
        </nav>
      </div>

      {!d || !h ? (
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The dashboard could not be loaded (HTTP ${res.status}).`}
        </p>
      ) : d.runs.total === 0 ? (
        <section className="card">
          <div className="empty">
            <b>No runs in the last {count(days, 'day')}</b>
            <span>
              {can(me, 'runs.start') ? (
                <>
                  <Link href={`${base}/tests`}>Open the tests</Link> and run one; its results show here.
                </>
              ) : (
                'Results show here once someone runs this project’s tests.'
              )}
            </span>
          </div>
        </section>
      ) : (
        <>
          <section className="stats" aria-label="In numbers">
            <div className="stat">
              <span className="stat-label">Runs</span>
              <b>{h.runs}</b>
              <span className="hint">{d.runs.byStatus.running + d.runs.byStatus.queued > 0 ? `${d.runs.byStatus.running + d.runs.byStatus.queued} still going` : `since ${formatDate(d.since)}`}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Runs that passed</span>
              <b className={d.runs.passRate === null ? '' : rateTone(d.runs.passRate)}>{h.runPassRate}</b>
              <span className="hint">of finished runs, cancelled ones left out</span>
            </div>
            <div className="stat">
              <span className="stat-label">Business processes passing</span>
              <b>
                {h.passingNow} of {h.processes}
              </b>
              <span className="hint">on their latest run</span>
            </div>
            <div className="stat">
              <span className="stat-label">Failing now</span>
              <b className={h.failing > 0 ? 'bad' : 'good'}>{h.failing}</b>
              <span className="hint">{h.failing > 0 ? 'listed below' : 'nothing to fix'}</span>
            </div>
          </section>
          {d.limited ? <p className="hint">This period has more than 500 runs; the dashboard counts the newest 500.</p> : null}

          <section className="card" aria-labelledby="failing">
            <div className="cardhead">
              <h2 id="failing">Failing now</h2>
              <span className="hint">Tests whose latest run did not pass, most recent first</span>
            </div>
            {d.failing.length === 0 ? (
              <p className="hint">Nothing is failing: every test that ran passed on its latest run.</p>
            ) : (
              <ul className="failing">
                {d.failing.map((f) => {
                  const s = flowStatus(f.last.status);
                  return (
                    <li key={f.file}>
                      <div className="failing-head">
                        <span className={`pill ${s.tone}`}>{s.label}</span>
                        <Link className="name" href={testHref(project.slug, f.file)}>
                          {f.name}
                        </Link>
                        <span className="mono hint wrap-any">{f.file}</span>
                      </div>
                      <p className="wrap-any">{failureLine(f)}</p>
                      <p className="hint">
                        {formatDate(f.last.at)} · {f.lastPassedAt ? `last passed ${formatDate(f.lastPassedAt)}` : `has not passed in the last ${count(days, 'day')}`} ·{' '}
                        <Link href={`${base}/runs/${f.last.runId}`}>Open the run</Link>
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="card" aria-labelledby="processes">
            <div className="cardhead">
              <h2 id="processes">Pass rate by business process</h2>
              <span className="hint">Each test is one business process; one result per run it was part of</span>
            </div>
            <div className="tblwrap">
              <table aria-label="Pass rate by business process">
                <thead>
                  <tr>
                    <th>Business process</th>
                    <th>Pass rate</th>
                    <th>Latest results</th>
                    <th>Latest</th>
                  </tr>
                </thead>
                {byFolder(d.processes).map((g) => (
                  <tbody key={g.folder}>
                    <tr className="grouprow">
                      <th colSpan={4} scope="colgroup">
                        {g.folder === '' ? 'Top folder' : `${g.folder}/`}
                      </th>
                    </tr>
                    {g.processes.map((p) => {
                      const s = flowStatus(p.last.status);
                      return (
                        <tr key={p.file}>
                          <td className="wrap-any">
                            <Link className="name" href={testHref(project.slug, p.file)}>
                              {p.name}
                            </Link>
                          </td>
                          <td>
                            <span className="rate">
                              <span className="ratebar" aria-hidden="true">
                                <span className={rateTone(p.passRate)} style={{ width: `${p.passRate * 100}%` }} />
                              </span>
                              <b>{percent(p.passRate)}</b>
                              <span className="hint">
                                {p.passed} of {p.results}
                              </span>
                            </span>
                          </td>
                          <td>
                            <span className="strip" role="img" aria-label={`Latest results, oldest first: ${timeline(p).map((r) => flowStatus(r.status).label.toLowerCase()).join(', ')}`}>
                              {timeline(p).map((r) => (
                                <Link key={r.runId} href={`${base}/runs/${r.runId}`} className={flowStatus(r.status).tone} title={`${flowStatus(r.status).label}, ${formatDate(r.at)}`} />
                              ))}
                            </span>
                          </td>
                          <td>
                            <Link href={`${base}/runs/${p.last.runId}`} className={`pill ${s.tone}`}>
                              {s.label}
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                ))}
              </table>
            </div>
          </section>

          <section className="card" aria-labelledby="recent">
            <div className="cardhead">
              <h2 id="recent">Recent runs</h2>
              <Link href={`${base}/runs`}>All runs</Link>
            </div>
            <div className="tblwrap">
              <table aria-label="Recent runs">
                <thead>
                  <tr>
                    <th>Result</th>
                    <th>Run</th>
                    <th>Environment</th>
                    <th>Started</th>
                  </tr>
                </thead>
                <tbody>
                  {d.recent.map((r) => {
                    const s = runStatus(r.status);
                    return (
                      <tr key={r.id}>
                        <td>
                          <Link href={`${base}/runs/${r.id}`} className={`pill ${s.tone}`}>
                            {s.label}
                          </Link>
                        </td>
                        <td className="wrap-any">
                          <Link href={`${base}/runs/${r.id}`}>{runTitle(r)}</Link>
                        </td>
                        <td className="mono">{r.environment ?? '–'}</td>
                        <td className="hint">{formatDate(r.startedAt ?? r.queuedAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </Shell>
  );
}
