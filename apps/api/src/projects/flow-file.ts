/**
 * Flow files for the studio (build plan slices 4.3 and 4.5): reading one with its validation issues, line numbers,
 * outline and a content hash, and saving one (ADR 0027). Only `*.flow.yaml` files inside the project's folder are
 * read or written.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isInside, listingOf, loadFlowFile, loadFlowText, type FlowListing } from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import { ApiError } from '../errors.js';

/** The largest flow file the API returns or saves; larger files are almost certainly not flows. */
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
  /** SHA-256 of the content. Send it back when saving, so a change made meanwhile is not overwritten. */
  hash: string;
  listing: FlowListing;
  description: string | null;
  requirement: string | null;
  outline: FlowOutlineStep[];
}

const FLOW_FILE = /\.flow\.ya?ml$/i;

export function hashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function notFound(file: string): ApiError {
  return new ApiError(404, 'flow_not_found', `There is no flow file ${file} in this project. List the project's flows with GET /v1/projects/{project}/flows and use a "file" value from there.`);
}

/** The file's path inside the project folder with forward slashes, or a 400 for anything that is not a flow file path. */
export function checkFlowPath(file: string): string {
  const wanted = file.trim().replace(/\\/g, '/');
  if (wanted === '' || wanted.includes('\0') || isAbsolute(wanted) || /^[A-Za-z]:/.test(wanted)) {
    throw new ApiError(400, 'invalid_request', 'Give the flow file as a path inside the project folder, for example payments/cash-out.flow.yaml.');
  }
  if (!FLOW_FILE.test(wanted)) {
    throw new ApiError(400, 'invalid_request', `${wanted} is not a flow file. Flow files end in .flow.yaml.`);
  }
  return wanted;
}

/**
 * Reads `file` (relative to `folder`, the project's flows folder) for the flow view. With `text`, that text is
 * shown as the file instead of what is on disk (a person's open pull request, ADR 0031).
 */
export async function readFlowSource(folder: string, root: string, file: string, text?: string): Promise<FlowSource> {
  const wanted = checkFlowPath(file);
  const path = resolve(folder, wanted);
  if (text === undefined) {
    if (!(await isInside(folder, path))) throw notFound(wanted);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) throw notFound(wanted);
    if (info.size > MAX_FLOW_BYTES) {
      throw new ApiError(413, 'flow_too_large', `${wanted} is ${Math.round(info.size / 1024)} KB; the studio shows flow files up to 1 MB. Split it into smaller flows.`);
    }
  }

  const [content, loaded] =
    text === undefined ? await Promise.all([readFile(path, 'utf8'), loadFlowFile(path, folder, { root })]) : [text, await loadFlowText(text, path, folder, { root })];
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
    hash: hashOf(content),
    listing: listingOf(loaded),
    description: flow?.description ?? null,
    requirement: flow?.requirement ?? null,
    outline,
  };
}

/** Validation issues of a flow's text as the API reports them (`details.issues`), each with its line. */
function issueList(content: string): { field: string; message: string; line: number | null }[] {
  return parseFlow(content)
    .issues.filter((i) => i.level === 'error')
    .map((i) => ({ field: i.path, message: i.message, line: i.line ?? null }));
}

/** Refuses text that is too large or not a valid flow (steps that only have a plain-English intent are fine). */
export function checkFlowContent(content: string): void {
  if (Buffer.byteLength(content, 'utf8') > MAX_FLOW_BYTES) {
    throw new ApiError(413, 'flow_too_large', 'The flow is larger than 1 MB. Split it into smaller flows.');
  }
  const issues = issueList(content);
  if (issues.length > 0) {
    throw new ApiError(400, 'invalid_flow', `The flow has ${issues.length} error${issues.length === 1 ? '' : 's'} and was not saved. ${issues.map((i) => `${i.field ? `${i.field}: ` : ''}${i.message}`).join('; ')}.`, { issues });
  }
}

/** The answer of POST /v1/projects/:projectId/flows/validate: the checks of saving and listing, nothing stored. */
export interface FlowValidation {
  file: string;
  /** True when the flow has no errors (warnings are allowed, as when saving). */
  valid: boolean;
  errors: number;
  warnings: number;
  listing: FlowListing;
  outline: FlowOutlineStep[];
}

/**
 * Checks a flow's text as if it were saved at `file` (so datasets next to it are found), without writing anything
 * (build plan 10.2, ADR 0046). Validation problems are the answer, not an error.
 */
export async function validateFlowSource(folder: string, root: string, file: string, content: string): Promise<FlowValidation> {
  if (Buffer.byteLength(content, 'utf8') > MAX_FLOW_BYTES) {
    throw new ApiError(413, 'flow_too_large', 'The flow is larger than 1 MB. Split it into smaller flows.');
  }
  const source = await readFlowSource(folder, root, file, content);
  const errors = source.listing.issues.filter((i) => i.level === 'error').length;
  return {
    file: source.file,
    valid: errors === 0,
    errors,
    warnings: source.listing.issues.length - errors,
    listing: source.listing,
    outline: source.outline,
  };
}

/**
 * Saves a flow file (ADR 0027). `expectedHash` is the hash the editor loaded; null creates a new file. The text must
 * be a valid flow (steps that only have a plain-English intent are fine). Written to a temporary file in the same
 * folder and renamed, so a reader never sees half a file.
 */
export async function writeFlowSource(folder: string, root: string, file: string, content: string, expectedHash: string | null): Promise<{ created: boolean; source: FlowSource }> {
  const wanted = checkFlowPath(file);
  checkFlowContent(content);

  const path = resolve(folder, wanted);
  if (!(await isInside(folder, path))) throw notFound(wanted);
  const existing = await readFile(path, 'utf8').catch(() => undefined);
  if (expectedHash === null && existing !== undefined) {
    throw new ApiError(409, 'flow_exists', `There is already a flow file ${wanted}. Choose another name, or open that file to change it.`);
  }
  if (expectedHash !== null) {
    if (existing === undefined) throw new ApiError(409, 'flow_changed', `${wanted} was deleted since you opened it. Save it as a new file instead.`);
    if (hashOf(existing) !== expectedHash) {
      throw new ApiError(409, 'flow_changed', `Someone changed ${wanted} since you opened it, so your version was not saved. Reload it to see their changes, then make yours again.`);
    }
  }

  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  // The folder now exists: check again after following links, so a linked folder cannot lead outside.
  if (!(await isInside(folder, dir))) throw notFound(wanted);
  const temp = join(dir, `.${randomBytes(6).toString('hex')}.chainwright-tmp`);
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temp, path);
  } catch (e) {
    await rm(temp, { force: true });
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      throw new ApiError(409, 'flows_read_only', `The API cannot write to the flows folder (${code}). In Docker Compose, mount it without :ro (ADR 0027).`);
    }
    throw e;
  }
  return { created: existing === undefined, source: await readFlowSource(folder, root, wanted) };
}
