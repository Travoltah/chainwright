/** Figma links, shared by the Author (designs, ADR 0058) and visual checks against a frame (ADR 0059). */

export interface FigmaLink {
  fileKey: string;
  /** The frame or layer the link points at, in the API's form (`12:34`). */
  nodeId?: string;
}

/**
 * The file key and, if the link has one, the chosen frame, from a Figma link (design, file or proto) or a bare key.
 * Links write node ids with a dash (`node-id=12-34`); the API uses a colon (`12:34`). A string is a plain-words error.
 */
export function figmaLink(link: string): FigmaLink | string {
  const text = link.trim();
  if (/^[A-Za-z0-9]{10,}$/.test(text)) return { fileKey: text };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return `"${link}" is not a Figma link. Copy the link from Figma (Share, Copy link), for example https://www.figma.com/design/<key>/<name>.`;
  }
  const m = /^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)/.exec(url.pathname);
  if (!/(^|\.)figma\.com$/.test(url.hostname) || !m?.[1]) {
    return `"${link}" is not a link to a Figma file. It should look like https://www.figma.com/design/<key>/<name>.`;
  }
  const node = url.searchParams.get('node-id') ?? url.searchParams.get('starting-point-node-id');
  return { fileKey: m[1], ...(node ? { nodeId: node.replace('-', ':') } : {}) };
}

/** A link to one frame, for a visual check; a string explains what is wrong. */
export function figmaFrameLink(link: string): Required<FigmaLink> | string {
  const parsed = figmaLink(link);
  if (typeof parsed === 'string') return parsed;
  if (!parsed.nodeId) return `"${link}" links to the whole Figma file. Link to one frame: in Figma, right-click the frame and choose Copy link to selection.`;
  return { fileKey: parsed.fileKey, nodeId: parsed.nodeId };
}
