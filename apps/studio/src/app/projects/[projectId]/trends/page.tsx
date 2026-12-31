import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { PassRateChart } from '../../../../components/trends';
import { percent, rateTone, testHref } from '../../../../lib/dashboard';
import { count, formatDate } from '../../../../lib/format';
import { formatDuration } from '../../../../lib/runs';
import { flakyLine, projectDays, TREND_WINDOWS, trendsHref, trendWindow, type TestTrend, type Trends } from '../../../../lib/trends';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

/** A test's newest results, oldest on the left, each a link to its run. */
function Recent({ base, test }: { base: string; test: TestTrend }) {
  return (
    <ol className="recent" aria-label={`Latest results of ${test.test}, oldest first`}>
      {[...test.recent].reverse().map((r) => (
        <li key={`${r.runId}-${r.row}`}>
          <Link className={r.status === 'passed' ? 'good' : 'bad'} href={`${base}/runs/${r.runId}`} aria-label={`${r.status === 'passed' ? 'Passed' : 'Failed'}, ${formatDate(r.at)}${r.row ? `, row ${r.row}` : ''}: open the run`} title={`${r.status === 'passed' ? 'Passed' : 'Failed'} ${formatDate(r.at)}`}>
            {r.status === 'passed' ? '✓' : '✗'}
          </Link>
        </li>
      ))}
    </ol>
  );
}

/** Pass rate over time and flaky tests, from the runs copied to ClickHouse (build plan 21.3, ADR 0064). */
export default async function TrendsPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ days?: string; environment?: string }> }) {
  const { projectId } = await params;
  const { days: daysParam, environment: envParam } = await searchParams;
  const days = trendWindow(daysParam);
  const environment = envParam?.trim() ? envParam.trim() : null;
  const here = trendsHref(projectId, days, environment);
  const me = await whoAmI(here, projectId);
  const { project, problem } = await loadProject(projectId, here);
  if (!project) {
    return (
      <Shell me={me} current="trends">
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
  const q = new URLSearchParams({ days: String(days), ...(environment ? { environment } : {}) });
  const res = await callApi<Trends | ApiErrorBody>(`/v1${base}/trends?${q.toString()}`, here);
  const t = res.status === 200 ? (res.body as Trends) : undefined;
  const flaky = t?.tests.filter((x) => x.flakiness.flaky) ?? [];
  const results = t?.tests.reduce((n, x) => n + x.results, 0) ?? 0;
  const passed = t?.tests.reduce((n, x) => n + x.passed, 0) ?? 0;
  const today = new Date().toISOString().slice(0, 10);

  return (
    <Shell me={me} project={project} current="trends">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={base}>{project.name}</Link> / Trends
      </p>
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Trends</h1>
          <p>How the tests have done over the last {count(days, 'day')}{environment ? ` in ${environment}` : ''}: the pass rate by day, the flaky tests, and each test&apos;s results and duration.</p>
        </div>
        <div className="filters">
          <nav className="seg" aria-label="Period">
            {TREND_WINDOWS.map((w) => (
              <Link key={w} href={trendsHref(project.slug, w, environment)} aria-current={w === days ? 'true' : undefined}>
                {w} days
              </Link>
            ))}
          </nav>
          {t && t.environments.length > 1 ? (
            <nav className="seg" aria-label="Environment">
              <Link href={trendsHref(project.slug, days, null)} aria-current={environment === null ? 'true' : undefined}>
                All
              </Link>
              {t.environments.map((e) => (
                <Link key={e} href={trendsHref(project.slug, days, e)} aria-current={e === environment ? 'true' : undefined}>
                  {e}
                </Link>
              ))}
            </nav>
          ) : null}
        </div>
      </div>

      {!t ? (
        <section className="card">
          <div className="empty">
            <b>{res.status === 503 ? 'Trends are not set up' : 'Trends could not be loaded'}</b>
            <span>{(res.body as ApiErrorBody).error?.message ?? `HTTP ${res.status}`}</span>
          </div>
        </section>
      ) : t.tests.length === 0 ? (
        <section className="card">
          <div className="empty">
            <b>No results in the last {count(days, 'day')}</b>
            <span>Runs show here a few seconds after they finish. The <Link href={base}>dashboard</Link> shows runs as they happen.</span>
          </div>
        </section>
      ) : (
        <>
          <section className="stats" aria-label="In numbers">
            <div className="stat">
              <span className="stat-label">Tests</span>
              <b>{t.tests.length}</b>
              <span className="hint">{count(results, 'result')}, one per run and data row</span>
            </div>
            <div className="stat">
              <span className="stat-label">Passed</span>
              <b className={rateTone(passed / results)}>{percent(passed / results)}</b>
              <span className="hint">of results, skipped ones left out</span>
            </div>
            <div className="stat">
              <span className="stat-label">Flaky tests</span>
              <b className={flaky.length ? 'warn' : 'good'}>{flaky.length}</b>
              <span className="hint">{flaky.length ? 'listed below' : 'none passed and failed on the same commit'}</span>
            </div>
          </section>

          <section className="card" aria-labelledby="by-day">
            <div className="cardhead">
              <h2 id="by-day">Pass rate by day</h2>
              <span className="hint">Every test&apos;s results each day (UTC), days with results only</span>
            </div>
            <PassRateChart days={projectDays(t)} period={days} today={today} />
          </section>

          <section className="card" aria-labelledby="flaky">
            <div className="cardhead">
              <h2 id="flaky">Flaky tests</h2>
              <span className="hint">Passed and failed on the same commit; without commits, results that keep changing back</span>
            </div>
            {flaky.length === 0 ? (
              <p className="hint">No flaky tests in this period.</p>
            ) : (
              <ul className="failing flaky">
                {flaky.map((f) => (
                  <li key={f.test}>
                    <div className="failing-head">
                      <span className="pill warn">Flaky</span>
                      <Link className="name" href={testHref(project.slug, f.test)}>
                        {f.test}
                      </Link>
                      <span className="hint">
                        {percent(f.passRate)} of {count(f.results, 'result')} passed
                      </span>
                    </div>
                    <p className="wrap-any">{flakyLine(f.flakiness)}</p>
                    <Recent base={base} test={f} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card" aria-labelledby="tests">
            <div className="cardhead">
              <h2 id="tests">Every test</h2>
              <span className="hint">Flaky first, then by pass rate, lowest first</span>
            </div>
            <div className="tblwrap">
              <table aria-label="Every test">
                <thead>
                  <tr>
                    <th>Test</th>
                    <th>Results</th>
                    <th>Passed</th>
                    <th>Median time</th>
                    <th>95% within</th>
                    <th>Latest results</th>
                  </tr>
                </thead>
                <tbody>
                  {t.tests.map((x) => (
                    <tr key={x.test}>
                      <td>
                        <Link className="name wrap-any" href={testHref(project.slug, x.test)}>
                          {x.test}
                        </Link>
                        {x.flakiness.flaky ? <span className="pill warn">Flaky</span> : null}
                      </td>
                      <td className="num">{x.results}</td>
                      <td className="num">
                        <span className={rateTone(x.passRate)}>{percent(x.passRate)}</span>
                      </td>
                      <td className="num">{formatDuration(x.durationMs.median)}</td>
                      <td className="num">{formatDuration(x.durationMs.p95)}</td>
                      <td>
                        <Recent base={base} test={x} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </Shell>
  );
}
