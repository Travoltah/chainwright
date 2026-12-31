import Link from 'next/link';
import { LiveRecording } from '../../../../../components/recorder';
import { Shell } from '../../../../../components/Shell';
import type { FlowListing } from '../../../../../lib/flows';
import type { RecordingView } from '../../../../../lib/recorder';
import { callApi, loadProject, whoAmI, type ApiErrorBody } from '../../../../../server/studio';

export const dynamic = 'force-dynamic';

/** A recording in progress (build plan 17.2b): the API's browser live, what has been recorded, and saving it. */
export default async function RecordingPage({ params }: { params: Promise<{ projectId: string; recordingId: string }> }) {
  const { projectId, recordingId } = await params;
  const here = `/projects/${encodeURIComponent(projectId)}/record/${encodeURIComponent(recordingId)}`;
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
  const res = await callApi<RecordingView | ApiErrorBody>(`/v1/projects/${encodeURIComponent(project.slug)}/recordings/${encodeURIComponent(recordingId)}`, here);
  const flows = await callApi<{ flows: FlowListing[] }>(`/v1/projects/${encodeURIComponent(project.slug)}/flows`, here);
  const files = flows.status === 200 ? flows.body.flows.map((f) => f.file) : [];
  return (
    <Shell me={me} project={project} current="tests">
      <p className="crumbs">
        <Link href="/">Projects</Link> / <Link href={`${base}/tests`}>{project.name}</Link> / <Link href={`${base}/record`}>Record a test</Link> / Recording
      </p>
      {res.status !== 200 ? (
        <>
          <p className="problem" role="alert">
            {(res.body as ApiErrorBody).error?.message ?? `The recording could not be loaded (HTTP ${res.status}).`}
          </p>
          <p>
            <Link className="btn primary" href={`${base}/record`}>
              Start a new recording
            </Link>
          </p>
        </>
      ) : (
        <>
          <div className="pagehead">
            <div>
              <p className="eyebrow">
                {project.name} · {(res.body as RecordingView).environment}
              </p>
              <h1>Recording</h1>
            </div>
          </div>
          <LiveRecording
            project={project.slug}
            recording={recordingId}
            width={(res.body as RecordingView).width}
            height={(res.body as RecordingView).height}
            lines={(res.body as RecordingView).lines}
            files={files}
          />
        </>
      )}
    </Shell>
  );
}
