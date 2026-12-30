/**
 * Reads a Figma prototype so the Author can write web steps before the page exists (build plan 16.2, ADR 0058).
 * The file comes from Figma's REST API with a personal access token; its screens (top-level frames), their texts,
 * components and prototype links become a short outline the model reads like a page snapshot.
 */

export const FIGMA_API_URL = 'https://api.figma.com';
/** The outline sent to the model stops here, with a note, so a large file cannot crowd out the rest. */
export const MAX_DESIGN_CHARS = 60_000;
const MAX_SCREENS = 30;
const MAX_TEXT = 200;

/** What the prompt shows: the file's name, where it came from, and the outline of its screens. */
export interface DesignGrounding {
  name: string;
  source: string;
  outline: string;
}

/** A Figma file as the REST API returns it (`GET /v1/files/:key`), the parts the Author reads. */
export interface FigmaFile {
  name: string;
  document: FigmaNode;
  components?: Record<string, { name: string }>;
}

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  characters?: string;
  componentId?: string;
  children?: FigmaNode[];
  /** Prototype links. */
  interactions?: { trigger?: { type?: string } | null; actions?: (FigmaAction | null)[] }[];
  /** The older single prototype link. */
  transitionNodeID?: string | null;
  /** Canvases: where the prototype starts. */
  flowStartingPoints?: { nodeId: string; name?: string }[];
}

interface FigmaAction {
  type?: string;
  destinationId?: string | null;
  navigation?: string;
  url?: string;
}

export class FigmaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FigmaError';
  }
}

/**
 * The file key and, if the link has one, the chosen frame, from a Figma link (design, file or proto) or a bare key.
 * Links write node ids with a dash (`node-id=12-34`); the API uses a colon (`12:34`).
 */
export function parseFigmaLink(link: string): { fileKey: string; nodeId?: string } {
  const text = link.trim();
  if (/^[A-Za-z0-9]{10,}$/.test(text)) return { fileKey: text };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new FigmaError(`"${link}" is not a Figma link. Copy the link from Figma (Share, Copy link), for example https://www.figma.com/design/<key>/<name>.`);
  }
  const m = /^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)/.exec(url.pathname);
  if (!/(^|\.)figma\.com$/.test(url.hostname) || !m?.[1]) {
    throw new FigmaError(`"${link}" is not a link to a Figma file. It should look like https://www.figma.com/design/<key>/<name>.`);
  }
  const node = url.searchParams.get('node-id') ?? url.searchParams.get('starting-point-node-id');
  return { fileKey: m[1], ...(node ? { nodeId: node.replace('-', ':') } : {}) };
}

/** Fetches a file through the Figma REST API and outlines its prototype for the Author. */
export async function readFigmaDesign(options: { link: string; token: string; apiUrl?: string; fetch?: typeof fetch }): Promise<DesignGrounding> {
  const { fileKey, nodeId } = parseFigmaLink(options.link);
  const base = (options.apiUrl ?? FIGMA_API_URL).replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${base}/v1/files/${encodeURIComponent(fileKey)}`, { headers: { 'X-Figma-Token': options.token, accept: 'application/json' } });
  } catch (e) {
    throw new FigmaError(`Could not reach Figma at ${base}: ${e instanceof Error ? e.message : String(e)}. Check the network, then try again.`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new FigmaError(`Figma refused the token (HTTP ${res.status}). Use a personal access token with "File content: read" access, from Figma's Settings, Security.`);
  }
  if (res.status === 404) throw new FigmaError(`Figma has no file ${fileKey}, or the token's account cannot open it. Check the link and share the file with that account.`);
  if (res.status === 429) throw new FigmaError('Figma is limiting requests for this token (HTTP 429). Wait a minute and try again.');
  if (!res.ok) throw new FigmaError(`Figma answered HTTP ${res.status} for file ${fileKey}. Try again later.`);
  const file = (await res.json()) as FigmaFile;
  if (!file?.document) throw new FigmaError(`Figma's answer for file ${fileKey} has no document. Check the link.`);
  return { name: file.name, source: `figma:${fileKey}${nodeId ? `?node-id=${nodeId}` : ''}`, outline: describeDesign(file, nodeId) };
}

const visible = (n: FigmaNode): boolean => n.visible !== false;
const oneLine = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
};
const quote = (s: string): string => `"${oneLine(s).replace(/"/g, "'")}"`;

/** Screens are a page's top-level frames, also inside sections. */
function screensOf(canvas: FigmaNode): FigmaNode[] {
  return (canvas.children ?? []).filter(visible).flatMap((n) => (n.type === 'SECTION' ? screensOf(n) : ['FRAME', 'COMPONENT', 'COMPONENT_SET'].includes(n.type) ? [n] : []));
}

function contains(node: FigmaNode, id: string): boolean {
  return node.id === id || (node.children ?? []).some((c) => contains(c, id));
}

function firstText(node: FigmaNode): string | undefined {
  if (node.type === 'TEXT' && node.characters?.trim()) return node.characters;
  for (const c of (node.children ?? []).filter(visible)) {
    const t = firstText(c);
    if (t) return t;
  }
  return undefined;
}

function links(node: FigmaNode): { trigger: string; action: FigmaAction }[] {
  const out = (node.interactions ?? []).flatMap((i) =>
    (i.actions ?? []).flatMap((a) => (a ? [{ trigger: i.trigger?.type ?? 'ON_CLICK', action: a }] : [])),
  );
  if (!out.length && node.transitionNodeID) out.push({ trigger: 'ON_CLICK', action: { type: 'NODE', destinationId: node.transitionNodeID, navigation: 'NAVIGATE' } });
  return out;
}

const TRIGGERS: Record<string, string> = {
  ON_CLICK: 'on click',
  ON_PRESS: 'on press',
  ON_HOVER: 'on hover',
  MOUSE_ENTER: 'on hover',
  ON_DRAG: 'on drag',
  AFTER_TIMEOUT: 'after a delay',
  ON_KEY_DOWN: 'on a key press',
};

/** The outline of a file's prototype: its screens from the starting one, each with its texts, components and links. */
export function describeDesign(file: FigmaFile, nodeId?: string): string {
  const canvases = (file.document.children ?? []).filter((c) => c.type === 'CANVAS' && visible(c));
  const canvas =
    (nodeId ? canvases.find((c) => contains(c, nodeId)) : undefined) ?? canvases.find((c) => c.flowStartingPoints?.length) ?? canvases.find((c) => screensOf(c).length) ?? canvases[0];
  if (!canvas) return `The Figma file "${file.name}" has no pages.`;
  const screens = screensOf(canvas);
  if (!screens.length) return `The page "${canvas.name}" of the Figma file "${file.name}" has no frames.`;

  // Where each node lives, so a link can name the screen it goes to.
  const screenOf = new Map<string, FigmaNode>();
  const index = (n: FigmaNode, screen: FigmaNode): void => {
    screenOf.set(n.id, screen);
    for (const c of n.children ?? []) index(c, screen);
  };
  for (const s of screens) index(s, s);
  const start =
    (nodeId ? screenOf.get(nodeId) : undefined) ?? (canvas.flowStartingPoints ?? []).map((p) => screenOf.get(p.nodeId)).find(Boolean) ?? screens[0]!;

  // Screens in the order a person meets them: from the start along the links, then the rest.
  const order: FigmaNode[] = [];
  const queue = [start];
  const seen = new Set<string>();
  const walkLinks = (n: FigmaNode, found: FigmaNode[]): void => {
    for (const l of links(n)) {
      const to = l.action.destinationId ? screenOf.get(l.action.destinationId) : undefined;
      if (to) found.push(to);
    }
    for (const c of (n.children ?? []).filter(visible)) walkLinks(c, found);
  };
  while (queue.length) {
    const s = queue.shift()!;
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    order.push(s);
    const next: FigmaNode[] = [];
    walkLinks(s, next);
    queue.push(...next);
  }
  for (const s of screens) if (!seen.has(s.id)) order.push(s);

  const componentName = (n: FigmaNode): string | undefined => (n.componentId ? file.components?.[n.componentId]?.name : undefined);
  const linkWords = (l: { trigger: string; action: FigmaAction }): string => {
    const when = TRIGGERS[l.trigger] ?? l.trigger.toLowerCase().replace(/_/g, ' ');
    const a = l.action;
    if (a.type === 'BACK') return `${when} goes back`;
    if (a.type === 'CLOSE') return `${when} closes the overlay`;
    if (a.type === 'URL' && a.url) return `${when} opens ${a.url}`;
    const to = a.destinationId ? screenOf.get(a.destinationId) : undefined;
    const target = to ? `screen ${quote(to.name)}` : 'another part of the design';
    if (a.navigation === 'OVERLAY') return `${when} opens the overlay ${target}`;
    if (a.navigation === 'SCROLL_TO') return `${when} scrolls to ${quote(a.destinationId ? (findName(screens, a.destinationId) ?? 'a layer') : 'a layer')}`;
    return `${when} goes to ${target}`;
  };

  const lines: string[] = [];
  lines.push(`Prototype ${quote(file.name)}, page ${quote(canvas.name)}, starting at screen ${quote(start.name)}.`);
  const shown = order.slice(0, MAX_SCREENS);
  for (const s of shown) {
    lines.push('');
    lines.push(`Screen ${quote(s.name)}${s === start ? ' (start)' : ''}`);
    const body: string[] = [];
    const walk = (n: FigmaNode, depth: number): void => {
      for (const c of (n.children ?? []).filter(visible)) {
        const pad = '  '.repeat(depth);
        const ls = links(c);
        const comp = componentName(c);
        if (ls.length) {
          // Something people act on: its label is its own text, and its texts are not listed again.
          const label = firstText(c) ?? c.name;
          body.push(`${pad}- ${quote(label)}${comp ? ` (component ${quote(comp)})` : ` (${c.type.toLowerCase()} ${quote(c.name)})`}: ${ls.map(linkWords).join('; ')}`);
          continue;
        }
        if (c.type === 'TEXT') {
          if (c.characters?.trim()) body.push(`${pad}- text ${quote(c.characters)}`);
          continue;
        }
        if (comp) {
          body.push(`${pad}- component ${quote(comp)} named ${quote(c.name)}`);
          walk(c, depth + 1);
          continue;
        }
        walk(c, depth);
      }
    };
    walk(s, 1);
    lines.push(...(body.length ? body : ['  (no text or components)']));
  }
  if (order.length > shown.length) lines.push('', `${order.length - shown.length} more screens are not shown.`);
  let out = lines.join('\n');
  if (out.length > MAX_DESIGN_CHARS) out = `${out.slice(0, MAX_DESIGN_CHARS)}\n… (the rest of the design is not shown)`;
  return out;
}

function findName(nodes: FigmaNode[], id: string): string | undefined {
  for (const n of nodes) {
    if (n.id === id) return n.name;
    const inner = findName(n.children ?? [], id);
    if (inner) return inner;
  }
  return undefined;
}
