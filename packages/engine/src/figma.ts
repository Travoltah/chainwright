/**
 * Figma frames as pictures, for visual checks against a design (build plan 16.3, ADR 0059): the frame is rendered
 * by Figma's images API at 1x, then downloaded from the address it returns.
 */
import { figmaFrameLink } from '@chainwright/flow-schema';

const FIGMA_API_URL = 'https://api.figma.com';

/** Renders a frame as PNG through `GET /v1/images/:key?ids=<node>&format=png&scale=1` and downloads it. */
export async function fetchFigmaFrame(options: { frame: string; token: string; apiUrl?: string; signal?: AbortSignal; fetch?: typeof fetch }): Promise<{ png: Buffer; fileKey: string; nodeId: string }> {
  const link = figmaFrameLink(options.frame);
  if (typeof link === 'string') throw new Error(link);
  if (!options.token) throw new Error('The Figma token is empty. Check the secret named in figma.token');
  const base = (options.apiUrl ?? FIGMA_API_URL).replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  const get = async (url: string, headers: Record<string, string>): Promise<Response> => {
    try {
      return await doFetch(url, { headers, ...(options.signal ? { signal: options.signal } : {}) });
    } catch (e) {
      throw new Error(`Could not reach Figma at ${new URL(url).origin}: ${e instanceof Error ? e.message : String(e)}. Check the network, then try again`);
    }
  };
  const res = await get(`${base}/v1/images/${encodeURIComponent(link.fileKey)}?ids=${encodeURIComponent(link.nodeId)}&format=png&scale=1`, { 'X-Figma-Token': options.token, accept: 'application/json' });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Figma refused the token (HTTP ${res.status}). Use a personal access token with "File content: read" access, from Figma's Settings, Security`);
  }
  if (res.status === 404) throw new Error(`Figma has no file ${link.fileKey}, or the token's account cannot open it. Check the frame link`);
  if (res.status === 429) throw new Error('Figma is limiting requests for this token (HTTP 429). Run again in a minute');
  if (!res.ok) throw new Error(`Figma answered HTTP ${res.status} when rendering frame ${link.nodeId}. Try again later`);
  const body = (await res.json()) as { err?: string | null; images?: Record<string, string | null> };
  const address = body.images?.[link.nodeId];
  if (!address) {
    throw new Error(`Figma did not render frame ${link.nodeId} of file ${link.fileKey}${body.err ? ` (${body.err})` : ''}. Check that the link points at a frame that still exists`);
  }
  const picture = await get(address, {});
  if (!picture.ok) throw new Error(`Downloading the rendered frame ${link.nodeId} from Figma failed (HTTP ${picture.status}). Try again`);
  return { png: Buffer.from(await picture.arrayBuffer()), fileKey: link.fileKey, nodeId: link.nodeId };
}
