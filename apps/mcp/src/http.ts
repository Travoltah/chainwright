/**
 * The MCP server over Streamable HTTP, for a team (ADR 0046, build plan 10.4). Stateless: every request gets a fresh
 * server, built for the token in that request's Authorization header, which is forwarded to the API and kept
 * nowhere. Requests from web pages whose origin is not allowed are refused, against DNS rebinding.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { ApiClient } from './api-client.js';
import { createChainwrightServer, type ServerOptions } from './server.js';
import type { HttpSettings } from './settings.js';

export const MCP_PATH = '/mcp';

export interface McpHttpServer {
  server: Server;
  handler: McpHttpHandler;
  close: () => Promise<void>;
}

/** A JSON-RPC error answer for requests refused before they reach MCP, with a plain message. */
function refuse(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }));
}

const BEARER = /^Bearer\s+(\S+)\s*$/i;

export function createMcpHttpServer(settings: Pick<HttpSettings, 'apiUrl' | 'allowedOrigins'>, options: ServerOptions & { onerror?: (err: Error) => void } = {}): McpHttpServer {
  const { onerror, ...serverOptions } = options;
  const handler = createMcpHandler(
    ({ authInfo }) => {
      // Only reached with a token: requests without one are refused below.
      return createChainwrightServer(new ApiClient({ url: settings.apiUrl, token: authInfo?.token ?? '', tokenSource: 'the Authorization: Bearer header' }), serverOptions);
    },
    { legacy: 'stateless', ...(onerror ? { onerror } : {}) },
  );
  const allowed = new Set(settings.allowedOrigins);

  const server = createServer((req, res) => {
    void serve(req, res).catch((err: unknown) => {
      onerror?.(err instanceof Error ? err : new Error(String(err)));
      if (!res.headersSent) refuse(res, 500, 'The MCP server failed to answer this request. Try again; if it keeps failing, check the mcp service logs.');
      else res.end();
    });
  });

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mcp.local');
    if (url.pathname === '/health') {
      res.writeHead(req.method === 'GET' ? 200 : 405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (url.pathname !== MCP_PATH) return refuse(res, 404, `Nothing here. The MCP endpoint is ${MCP_PATH}.`);

    // Browsers send Origin; MCP clients outside a browser do not. A page on an origin not listed is refused, so a
    // web page cannot reach this server through DNS rebinding.
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.has(origin)) {
      return refuse(res, 403, `Requests from ${origin} are not allowed. Add the origin to CW_MCP_ALLOWED_ORIGINS if this page should use the MCP server.`);
    }

    const token = BEARER.exec(req.headers.authorization ?? '')?.[1];
    if (!token) {
      return refuse(
        res,
        401,
        'Send your Chainwright API token as "Authorization: Bearer <token>" (create one with POST /v1/tokens, or ask an admin). The MCP server acts with your token only.',
        { 'www-authenticate': 'Bearer realm="chainwright"' },
      );
    }

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(url, {
      method: req.method ?? 'GET',
      headers,
      signal: abort.signal,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
    } as RequestInit);

    const response = await handler.fetch(request, { authInfo: { token, clientId: 'chainwright-mcp', scopes: [] } });
    const out: Record<string, string[]> = {};
    response.headers.forEach((value, name) => (out[name] ??= []).push(value));
    res.writeHead(response.status, out);
    if (!response.body) return void res.end();
    // Streams (SSE progress, then the result) are passed on as they come.
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      if (!res.write(chunk)) await new Promise<void>((ok) => res.once('drain', ok));
    }
    res.end();
  }

  return {
    server,
    handler,
    close: async () => {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
