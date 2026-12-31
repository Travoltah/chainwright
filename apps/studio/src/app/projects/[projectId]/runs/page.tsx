import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { formatDate } from '../../../../lib/format';
import { describeSelection, formatDuration, runStatus, startedBy, type Run } from '../../../../lib/runs';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

function duration(run: Run): string {
  if (!run.startedAt) return '–';
  if (!run.finishedAt) return 'running';
  return formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt));
}

export default async function RunsPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ before?: string }> }) {
  const { projectId } = await params;
  const { before } = await searchParams;
  const here = `/projects/${encodeURIComponent(projectId)}/runs`;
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
  const base = `/projects/${encodeURIComponent(project.slug)}/runs`;
  const res = await callApi<{ runs: Run[]; next: string | null } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/runs?limit=25${before ? `&before=${encodeURIComponent(before)}` : ''}`, here);
  const page = res.status === 200 ? (res.body as { runs: Run[]; next: string | null }) : undefined;

  return (
    <Shell me={me} project={project} current="runs">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={`/projects/${encodeURIComponent(project.slug)}/tests`}>{project.name}</Link> / Runs
      </p>
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Runs</h1>
          <p>Every time this project&apos;s tests ran, newest first. Start a run from the Tests page.</p>
        </div>
      </div>
      <section className="card">
        {!page ? (
          <p className="problem" role="alert">
            {(res.body as ApiErrorBody).error?.message ?? `The runs could not be loaded (HTTP ${res.status}).`}
          </p>
        ) : page.runs.length === 0 ? (
          <div className="empty">
            <b>No runs yet</b>
            <span>
              <Link href={`/projects/${encodeURIComponent(project.slug)}/tests`}>Open the tests</Link> to start one.
            </span>
          </div>
        ) : (
          <div className="tblwrap">
            <table aria-label="Runs">
              <thead>
                <tr>
                  <th>Result</th>
                  <th>Tests</th>
                  <th>Environment</th>
                  <th>Started</th>
                  <th>Duration</th>
                  <th>By</th>
                </tr>
              </thead>
              <tbody>
                {page.runs.map((r) => {
                  const s = runStatus(r.status);
                  return (
                    <tr key={r.id}>
                      <td>
                        <Link href={`${base}/${r.id}`} className={`pill ${s.tone}`}>
                          {s.label}
                        </Link>
                      </td>
                      <td className="wrap-any">
                        <Link href={`${base}/${r.id}`}>{describeSelection(r.selection)}</Link>
                      </td>
                      <td className="mono">{r.environment ?? '–'}</td>
                      <td className="hint">{formatDate(r.startedAt ?? r.queuedAt)}</td>
                      <td className="num">{duration(r)}</td>
                      <td className="hint wrap-any">{r.trigger === 'schedule' ? 'Schedule' : startedBy(r)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {page?.next ? (
          <p>
            <Link className="btn" href={`${base}?before=${encodeURIComponent(page.next)}`}>
              Older runs
            </Link>
          </p>
        ) : null}
      </section>
    </Shell>
  );
}
