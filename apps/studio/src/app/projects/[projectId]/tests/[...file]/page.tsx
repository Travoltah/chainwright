import Link from 'next/link';
import { Shell } from '../../../../../components/Shell';
import { RunForm } from '../../../../../components/runs';
import { can } from '../../../../../lib/access';
import { count } from '../../../../../lib/format';
import { fromGitNote } from '../../../../../lib/repository';
import { annotate, channelName, folderOf, isBroken, issueCounts, statusOf, titleOf, yamlTokens, type FlowListing, type Issue } from '../../../../../lib/flows';
import { callApi, environmentNames, loadProject, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

interface OutlineStep {
  phase: 'setup' | 'steps' | 'teardown';
  id: string;
  name: string | null;
  channel: string | null;
  intent: string | null;
  line: number | null;
}

interface FlowSource {
  file: string;
  content: string;
  listing: FlowListing;
  description: string | null;
  requirement: string | null;
  outline: OutlineStep[];
}

/** Path segments may arrive encoded or not; a segment that does not decode is used as it is. */
function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const PHASES: Record<OutlineStep['phase'], string> = { setup: 'Before the test', steps: 'Steps', teardown: 'Afterwards' };

function IssueLine({ issue }: { issue: Issue }) {
  return (
    <>
      <span className={`pill ${issue.level === 'error' ? 'bad' : 'warn'}`}>{issue.level === 'error' ? 'Error' : 'Warning'}</span>
      <span>
        {issue.message}
        {issue.path ? <span className="hint mono"> ({issue.path})</span> : null}
      </span>
    </>
  );
}

export default async function FlowPage({ params, searchParams }: { params: Promise<{ projectId: string; file: string[] }>; searchParams: Promise<{ made?: string; recorded?: string; secrets?: string }> }) {
  const { projectId, file: parts } = await params;
  const { made, recorded, secrets } = await searchParams;
  const file = parts.map(decodePart).join('/');
  const here = `/projects/${encodeURIComponent(projectId)}/tests/${parts.join('/')}`;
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
  const tests = `/projects/${encodeURIComponent(project.slug)}/tests`;
  const res = await callApi<FlowSource | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/flows/source?file=${encodeURIComponent(file)}`, here);
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={tests}>{project.name}</Link> / {folderOf(file) ? `${folderOf(file)}/` : ''}
      {file.slice(file.lastIndexOf('/') + 1)}
    </p>
  );
  if (res.status !== 200) {
    return (
      <Shell me={me} project={project} current="tests">
        {crumbs}
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The test could not be loaded (HTTP ${res.status}).`}
        </p>
        <p>
          <Link href={tests}>Back to the tests</Link>
        </p>
      </Shell>
    );
  }

  const source = res.body as FlowSource;
  const flow = source.listing;
  const status = statusOf(flow);
  const { errors, warnings } = issueCounts(flow.issues);
  const { lines, unplaced } = annotate(source.content, flow.issues);
  const phases = (['setup', 'steps', 'teardown'] as const).filter((p) => source.outline.some((s) => s.phase === p));
  const mayRun = can(me, 'runs.start') && status.tone !== 'bad';
  const mayWrite = can(me, 'flows.write');
  const environments = mayRun ? await environmentNames(project.slug, here) : [];

  return (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{isBroken(flow) ? 'Test (cannot run yet)' : flow.id}</p>
          <h1>{titleOf(flow)}</h1>
          {source.description ? <p>{source.description}</p> : null}
        </div>
        <span className={`pill ${status.tone}`}>{status.label}</span>
      </div>

      {made ? (
        <p className="notice" role="status">
          Made from the {made} template. Review the values, then run it.
        </p>
      ) : null}
      {recorded ? (
        <p className="notice" role="status">
          Recorded and saved. Add checks of what should be true afterwards (expect), then run it.
          {secrets ? ` Typed values that looked like secrets were not saved; the test uses ${secrets.split(',').map((s) => `\${secrets.${s}}`).join(', ')}, so the environment needs ${secrets.split(',').length === 1 ? 'that secret' : 'those secrets'}.` : ''}
        </p>
      ) : null}
      {project.repository ? <p className="hint">{fromGitNote(project.repository.provider)}</p> : null}
      <p className="actions">
        {mayWrite ? (
          <a className="btn" href={`/projects/${encodeURIComponent(project.slug)}/editor?file=${encodeURIComponent(source.file)}`}>
            Edit in plain English
          </a>
        ) : null}
        <a className="btn" href={`/projects/${encodeURIComponent(project.slug)}/builder?file=${encodeURIComponent(source.file)}`}>
          {mayWrite ? (isBroken(flow) ? 'Fix it in the visual builder' : 'Open in the visual builder') : 'See it as a diagram'}
        </a>
      </p>
      {mayRun ? (
        <section className="card" aria-label="Run this test">
          <RunForm project={project.slug} environments={environments} paths={[source.file]} label="Run this test" back={here} many={false} />
        </section>
      ) : null}
      <section className="card">
        <dl className="kv">
          <dt>File</dt>
          <dd className="mono">{source.file}</dd>
          {!isBroken(flow) ? (
            <>
              <dt>Channels</dt>
              <dd className="chips">
                {flow.channels.map((c) => (
                  <span key={c} className={`ch ${c}`}>
                    {channelName(c)}
                  </span>
                ))}
              </dd>
              <dt>Steps</dt>
              <dd>
                {flow.steps}
                {flow.rows !== null ? `, run once for each of ${count(flow.rows, 'data row')}` : ''}
              </dd>
              <dt>Tags</dt>
              <dd className="chips">
                {flow.tags.length === 0 ? (
                  <span className="hint">None</span>
                ) : (
                  flow.tags.map((t) => (
                    <a key={t} className="tag" href={`${tests}?tag=${encodeURIComponent(t)}`}>
                      {t}
                    </a>
                  ))
                )}
              </dd>
            </>
          ) : null}
          {source.requirement ? (
            <>
              <dt>Requirement</dt>
              <dd className="mono">{source.requirement}</dd>
            </>
          ) : null}
        </dl>
      </section>

      {flow.issues.length > 0 ? (
        <section className={`card ${errors > 0 ? 'danger-zone' : ''}`} aria-labelledby="issues-h">
          <h2 id="issues-h">{errors > 0 ? `${count(errors, 'error')} to fix before this test can run` : `${count(warnings, 'warning')}`}</h2>
          <ul className="issues">
            {flow.issues.map((issue, i) => (
              <li key={i}>
                <IssueLine issue={issue} />
                {issue.line !== null && issue.line <= lines.length ? (
                  <a className="hint at" href={`#L${issue.line}`}>
                    Line {issue.line}
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="hint">Each one is also shown under its line in the file below. Fix them in the flow file; the studio editor comes later.</p>
        </section>
      ) : null}

      <div className="split">
        <section className="card" aria-labelledby="yaml-h">
          <div className="cardhead">
            <h2 id="yaml-h">Flow file</h2>
            <span className="hint">{count(lines.length, 'line')}</span>
          </div>
          {unplaced.length > 0 ? (
            <ul className="issues">
              {unplaced.map((issue, i) => (
                <li key={i}>
                  <IssueLine issue={issue} />
                </li>
              ))}
            </ul>
          ) : null}
          <div className="code-view" role="region" aria-label={`Contents of ${source.file}`} tabIndex={0}>
            {lines.map((line) => (
              <div className={`ln${line.issues.length > 0 ? ' hit' : ''}`} id={`L${line.n}`} key={line.n}>
                <a className="num" href={`#L${line.n}`} aria-label={`Line ${line.n}`}>
                  {line.n}
                </a>
                <span className="src">
                  {yamlTokens(line.text).map((t, i) => (
                    <span key={i} className={t.kind === 'key' ? 'k' : t.kind === 'comment' ? 'c' : t.kind === 'dash' ? 'd' : undefined}>
                      {t.text}
                    </span>
                  ))}
                </span>
                {line.issues.map((issue, i) => (
                  <div key={i} className={`note ${issue.level}`} role="note">
                    <b>{issue.level === 'error' ? 'Error' : 'Warning'}:</b> {issue.message}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>

        <section className="card" aria-labelledby="outline-h">
          <h2 id="outline-h">Steps</h2>
          {source.outline.length === 0 ? (
            <p className="hint">The steps cannot be listed until the errors are fixed.</p>
          ) : (
            phases.map((phase) => (
              <div key={phase} className="stack">
                <p className="phase">{PHASES[phase]}</p>
                <ol className="outline">
                  {source.outline
                    .filter((s) => s.phase === phase)
                    .map((s) => (
                      <li key={`${phase}:${s.id}`}>
                        <a href={s.line !== null ? `#L${s.line}` : '#yaml-h'}>
                          {s.channel ? <span className={`ch ${s.channel}`}>{channelName(s.channel)}</span> : <span />}
                          <span className="sid">{s.id}</span>
                          <span className="what">{s.name ?? s.intent ?? <span className="hint">No description</span>}</span>
                        </a>
                      </li>
                    ))}
                </ol>
              </div>
            ))
          )}
        </section>
      </div>
    </Shell>
  );
}
