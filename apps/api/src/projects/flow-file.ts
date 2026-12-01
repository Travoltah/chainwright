/**
 * One flow file for the studio's flow view (build plan slice 4.3): its text, what it contains, its validation issues
 * with line numbers, and an outline of its steps. Only `*.flow.yaml` files inside the project's folder are served.
 */
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { isInside, listingOf, loadFlowFile, type FlowListing } from '@chainwright/engine';
import { ApiError } from '../errors.js';

/** The largest flow file the API returns; larger files are almost certainly not flows. */
export const MAX_FLOW_BYTES = 1024 * 1024;

export interface FlowOutlineStep {
  phase: 'setup' | 'steps' | 'teardown';
  id: string;
  name: string | null;
  channel: string | null;
  intent: string | null;
  /** 1-based line where the step starts in the file, when known. */
  line: number | null;
}

export interface FlowSource {
  /** The file's path inside the project folder, with forward slashes. */
  file: string;
  content: string;
  listing: FlowListing;
  description: string | null;
  requirement: string | null;
  outline: FlowOutlineStep[];
}

const FLOW_FILE = /\.flow\.ya?ml$/i;

function notFound(file: string): ApiError {
  return new ApiError(404, 'flow_not_found', `There is no flow file ${file} in this project. List the project's flows with GET /v1/projects/{project}/flows and use a "file" value from there.`);
}

/** Reads `file` (relative to `folder`, the project's flows folder) for the flow view. */
export async function readFlowSource(folder: string, root: string, file: string): Promise<FlowSource> {
  const wanted = file.trim().replace(/\\/g, '/');
  if (wanted === '' || wanted.includes('\0') || isAbsolute(wanted) || /^[A-Za-z]:/.test(wanted)) {
    throw new ApiError(400, 'invalid_request', 'Give the flow file as a path inside the project folder, for example payments/cash-out.flow.yaml.');
  }
  if (!FLOW_FILE.test(wanted)) {
    throw new ApiError(400, 'invalid_request', `${wanted} is not a flow file. Flow files end in .flow.yaml.`);
  }
  const path = resolve(folder, wanted);
  if (!(await isInside(folder, path))) throw notFound(wanted);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw notFound(wanted);
  if (info.size > MAX_FLOW_BYTES) {
    throw new ApiError(413, 'flow_too_large', `${wanted} is ${Math.round(info.size / 1024)} KB; the studio shows flow files up to 1 MB. Split it into smaller flows.`);
  }

  const [content, loaded] = await Promise.all([readFile(path, 'utf8'), loadFlowFile(path, folder, { root })]);
  const flow = loaded.flow;
  const outline: FlowOutlineStep[] = [];
  if (flow) {
    for (const phase of ['setup', 'steps', 'teardown'] as const) {
      flow[phase].forEach((step, i) => {
        const s = step as { id: string; name?: string; intent?: string; channel?: string };
        outline.push({ phase, id: s.id, name: s.name ?? null, channel: s.channel ?? null, intent: s.intent ?? null, line: loaded.lineOf([phase, i]) ?? null });
      });
    }
  }
  return {
    file: wanted,
    content,
    listing: listingOf(loaded),
    description: flow?.description ?? null,
    requirement: flow?.requirement ?? null,
    outline,
  };
}
