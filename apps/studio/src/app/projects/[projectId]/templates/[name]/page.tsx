import Link from 'next/link';
import { Shell } from '../../../../../components/Shell';
import { TemplateForm } from '../../../../../components/templates';
import { can, notAllowed } from '../../../../../lib/access';
import { templateFields, type TemplateEntry } from '../../../../../lib/templates';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

/** New test from a template (build plan 13.3): the form for one template's values. */
export default async function TemplatePage({ params }: { params: Promise<{ projectId: string; name: string }> }) {
  const { projectId, name: rawName } = await params;
  const name = decodeURIComponent(rawName);
  const here = `/projects/${encodeURIComponent(projectId)}/templates/${encodeURIComponent(name)}`;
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
      <Link href="/">Projects</Link> / <Link href={`${base}/tests`}>{project.name}</Link> / <Link href={`${base}/templates`}>Templates</Link> / {name}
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
  const res = await callApi<{ templates: TemplateEntry[] } | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/templates`, here);
  const template = res.status === 200 ? (res.body as { templates: TemplateEntry[] }).templates.find((t) => t.name === name) : undefined;
  if (!template) {
    return (
      <Shell me={me} project={project} current="tests">
        {crumbs}
        <p className="problem" role="alert">
          {res.status === 200 ? (
            <>
              There is no usable template called {name}. <Link href={`${base}/templates`}>Choose another template</Link>.
            </>
          ) : (
            ((res.body as ApiErrorBody).error?.message ?? `The templates could not be loaded (HTTP ${res.status}).`)
          )}
        </p>
      </Shell>
    );
  }

  return (
    <Shell me={me} project={project} current="tests">
      {crumbs}
      <div className="pagehead">
        <div>
          <p className="eyebrow">New test from a template</p>
          <h1>{template.title}</h1>
          <p>{template.description}</p>
        </div>
      </div>
      <TemplateForm project={project.slug} template={template.name} title={template.title} fields={templateFields(template)} file={`${template.name}.flow.yaml`} />
    </Shell>
  );
}
