import Link from 'next/link';
import { Shell } from '../../../../components/Shell';
import { can, notAllowed } from '../../../../lib/access';
import type { BrokenTemplate, TemplateEntry } from '../../../../lib/templates';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../server/studio';

export const dynamic = 'force-dynamic';

/** New test from a template (build plan 13.3): the templates to choose from. */
export default async function TemplatesPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const here = `/projects/${encodeURIComponent(projectId)}/templates`;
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
  const crumbs = (
    <p className="crumbs">
      <Link href="/">Projects</Link> / <Link href={`${base}/tests`}>{project.name}</Link> / New test from a template
    </p>
  );
  if (!can(me, 'flows.write')) {
    return (
      <Shell me={me} project={project} current="tests">
        {crumbs}
        <p className="problem" role="alert">
          {notAllowed(me, 'change tests')}
        </p>
      </Shell>
    );
  }
  const res = await callApi<{ templates: TemplateEntry[]; broken: BrokenTemplate[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/templates`, here);
  const list = res.status === 200 ? (res.body as { templates: TemplateEntry[]; broken: BrokenTemplate[] }) : undefined;

  return (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <div className="pagehead">
        <div>
          <p className="eyebrow">{project.name}</p>
          <h1>New test from a template</h1>
          <p>
            Choose a business process, then give the values for your system: numbers, amounts, menu choices and texts. The test is written for you
            to review and run.
          </p>
        </div>
      </div>
      {!list ? (
        <p className="problem" role="alert">
          {(res.body as ApiErrorBody).error?.message ?? `The templates could not be loaded (HTTP ${res.status}).`}
        </p>
      ) : (
        <>
          <section className="card" aria-label="Templates">
            {list.templates.length === 0 ? (
              <div className="empty">
                <b>No templates</b>
              </div>
            ) : (
              <ul className="templates">
                {list.templates.map((t) => (
                  <li key={t.name}>
                    <Link className="name" href={`${base}/templates/${encodeURIComponent(t.name)}`}>
                      {t.title}
                    </Link>{' '}
                    {t.origin === 'project' ? <span className="pill">This project</span> : null}
                    <div>{t.description}</div>
                    <div className="hint mono">{t.name}</div>
                  </li>
                ))}
              </ul>
            )}
            <p className="hint">
              Add your team&apos;s own as <span className="mono">&lt;name&gt;.template.yaml</span> files in the <span className="mono">templates</span> folder of the
              project&apos;s flows folder; one with the same name as Chainwright&apos;s is used instead of it.
            </p>
          </section>
          {list.broken.length > 0 ? (
            <section className="card" aria-label="Templates with mistakes">
              <h2>Templates with mistakes</h2>
              <p className="hint">These cannot make a test until their files are fixed.</p>
              <ul>
                {list.broken.map((b) => (
                  <li key={b.name}>
                    <span className="mono">{b.name}</span>: {b.issues.map((i) => `${i.line ? `line ${i.line}: ` : ''}${i.message}`).join('; ')}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </Shell>
  );
}
