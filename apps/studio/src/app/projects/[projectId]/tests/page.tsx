import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { RunForm } from '../../../../components/runs';
import { SyncRepositoryForm } from '../../../../components/forms';
import { can } from '../../../../lib/access';
import { count, formatDate } from '../../../../lib/format';
import { flowsSource, fromGitNote } from '../../../../lib/repository';
import { channelName, filterFlows, flowHref, groupByFolder, groupByTag, isBroken, statusOf, tagCounts, titleOf, type FlowListing } from '../../../../lib/flows';
import { callApi, environmentNames, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

type View = 'folder' | 'tag';

export default async function TestsPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<{ by?: string; tag?: string; q?: string; repository?: string }> }) {
  const { projectId } = await params;
  const query = await searchParams;
  const view: View = query.by === 'tag' ? 'tag' : 'folder';
  const tag = query.tag?.trim() || undefined;
  const q = query.q?.trim() || undefined;
  const repoEvent = query.repository;
  const here = `/projects/${encodeURIComponent(projectId)}/tests`;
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
  const base = `/projects/${encodeURIComponent(project.slug)}/tests`;
  const source = flowsSource(project);
  const res = await callApi<{ flows: FlowListing[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/flows`, here);
  const all = res.status === 200 ? (res.body as { flows: FlowListing[] }).flows : undefined;

  /** A link to this page with some of its options changed. */
  const link = (change: { by?: View; tag?: string | null; q?: string | null }): string => {
    const p = new URLSearchParams();
    const by = change.by ?? view;
    const t = change.tag === null ? undefined : (change.tag ?? tag);
    const s = change.q === null ? undefined : (change.q ?? q);
    if (by === 'tag') p.set('by', 'tag');
    if (t) p.set('tag', t);
    if (s) p.set('q', s);
    const qs = p.toString();
    return qs ? `${base}?${qs}` : base;
  };

  const flows = all ? filterFlows(all, { tag, q }) : [];
  const groups = view === 'tag' ? groupByTag(flows, tag) : groupByFolder(flows);
  const tags = all ? tagCounts(all) : [];
  const broken = all ? all.filter((f) => statusOf(f).tone === 'bad').length : 0;
  const mayRun = can(me, 'runs.start');
  const environments = mayRun ? await environmentNames(project.slug, here) : [];
  // Only tests that can run; with a filter, exactly the ones shown.
  const runnable = flows.filter((f) => !isBroken(f) && statusOf(f).tone !== 'bad');
  const filtered = Boolean(tag || q);
  const runLabel = filtered ? `Run the ${count(runnable.length, 'test')} shown` : `Run all ${count(runnable.length, 'test')}`;

  return (
    <Shell me={me} project={project} current="tests">
      <p className="crumbs">
        <Link href="/">Projects</Link> / {project.name}
      </p>
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>Tests</h1>
          <p>
            {source.text}
            {all ? `: ${count(all.length, 'flow')}${broken > 0 ? `, ${broken} broken` : ''}.` : '.'}
            {project.repository?.syncedAt ? <span className="hint"> Pulled {formatDate(project.repository.syncedAt)}.</span> : null}
          </p>
        </div>
        <div className="actions">
          {can(me, 'flows.write') ? (
            <>
              <a className="btn primary" href={`/projects/${encodeURIComponent(project.slug)}/editor`}>
                New test
              </a>
              <a className="btn" href={`/projects/${encodeURIComponent(project.slug)}/templates`}>
                New from a template
              </a>
              <a className="btn" href={`/projects/${encodeURIComponent(project.slug)}/record`}>
                Record a test
              </a>
            </>
          ) : null}
        <nav className="seg" aria-label="Group by">
          <a href={link({ by: 'folder' })} aria-current={view === 'folder' ? 'true' : undefined}>
            By folder
          </a>
          <a href={link({ by: 'tag' })} aria-current={view === 'tag' ? 'true' : undefined}>
            By tag
          </a>
        </nav>
        </div>
      </div>

      {repoEvent === 'synced' ? (
        <p className="notice" role="status">
          Pulled the repository.
        </p>
      ) : null}
      {project.repository ? (
        <section className="card" aria-label="Where the tests come from">
          {project.repository.syncError ? (
            <p className="problem" role="alert">
              The last pull failed, so these are the tests at the commit shown above. {project.repository.syncError}
            </p>
          ) : null}
          <p className="hint">{fromGitNote(project.repository?.provider)}</p>
          {mayRun ? <SyncRepositoryForm project={project.slug} back={here} /> : null}
        </section>
      ) : null}
      {!all ? (
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The tests could not be loaded (HTTP ${res.status}).`}
        </p>
      ) : (
        <>
          {mayRun && runnable.length > 0 ? (
            <section className="card" aria-label="Run tests">
              <RunForm project={project.slug} environments={environments} paths={runnable.map((f) => f.file)} label={runLabel} back={here} many={runnable.length > 1} />
              {broken > 0 ? <p className="hint">Broken tests are left out of runs until they are fixed.</p> : null}
            </section>
          ) : null}
          <section className="card" aria-label="Filters">
            <form className="searchform" method="get" action={base} role="search">
              {view === 'tag' ? <input type="hidden" name="by" value="tag" /> : null}
              {tag ? <input type="hidden" name="tag" value={tag} /> : null}
              <label htmlFor="q" className="sr-only">
                Search tests
              </label>
              <input id="q" name="q" type="search" defaultValue={q ?? ''} placeholder="Search by name, id, file or tag" />
              <button type="submit" className="btn">
                Search
              </button>
              {q ? (
                <a className="btn link" href={link({ q: null })}>
                  Clear search
                </a>
              ) : null}
            </form>
            {tags.length > 0 ? (
              <nav className="filters" aria-label="Filter by tag">
                <a className="fchip" href={link({ tag: null })} aria-current={!tag ? 'true' : undefined}>
                  All tags
                </a>
                {tags.map((t) => (
                  <a key={t.tag} className="fchip" href={link({ tag: t.tag })} aria-current={tag === t.tag ? 'true' : undefined}>
                    {t.tag} <span className="hint">{t.count}</span>
                  </a>
                ))}
              </nav>
            ) : null}
          </section>

          {all.length === 0 ? (
            <section className="card">
              <div className="empty">
                <b>No tests yet</b>
                <span>
                  {project.repository ? (
                    <>
                      Add <span className="mono">.flow.yaml</span> files to the repository folder and push them; they appear here after the next pull.
                    </>
                  ) : (
                    <>
                      Add <span className="mono">.flow.yaml</span> files to <span className="mono">{project.flowsPath}</span> in the flows folder; they appear here.
                    </>
                  )}
                </span>
              </div>
            </section>
          ) : flows.length === 0 ? (
            <section className="card">
              <div className="empty">
                <b>No tests match</b>
                <span>
                  <a href={link({ tag: null, q: null })}>Show all tests</a>
                </span>
              </div>
            </section>
          ) : (
            groups.map((g) => (
              <section className="card" key={g.key || '(none)'} aria-labelledby={`g-${g.key}`}>
                <div className="grouphead">
                  <h2 id={`g-${g.key}`}>{view === 'tag' ? (g.key ? `#${g.key}` : 'No tag') : g.key ? `${g.key}/` : 'Top folder'}</h2>
                  <span className="hint">{count(g.flows.length, 'test')}</span>
                </div>
                <div className="tblwrap">
                  <table className="flows">
                    <thead>
                      <tr>
                        <th>Test</th>
                        <th>Channels</th>
                        <th>Steps</th>
                        <th>Tags</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.flows.map((f) => {
                        const status = statusOf(f);
                        return (
                          <tr key={`${g.key}:${f.file}`}>
                            <td>
                              <Link className="name" href={flowHref(project.slug, f.file)}>
                                {titleOf(f)}
                              </Link>
                              <div className="hint mono wrap-any">{f.file}</div>
                            </td>
                            <td>
                              <span className="chips">
                                {isBroken(f) ? '–' : f.channels.map((c) => <span key={c} className={`ch ${c}`}>{channelName(c)}</span>)}
                              </span>
                            </td>
                            <td className="num">
                              {isBroken(f) ? '–' : f.steps}
                              {!isBroken(f) && f.rows !== null ? <div className="hint rows-note">× {count(f.rows, 'row')}</div> : null}
                            </td>
                            <td>
                              <span className="chips">
                                {isBroken(f)
                                  ? null
                                  : f.tags.map((t) => (
                                      <a key={t} className="tag" href={link({ tag: t })}>
                                        {t}
                                      </a>
                                    ))}
                              </span>
                            </td>
                            <td>
                              <span className={`pill ${status.tone}`}>{status.label}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            ))
          )}
        </>
      )}
    </Shell>
  );
}
