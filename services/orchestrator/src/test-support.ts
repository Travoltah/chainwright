/** Test helpers: a local stand-in for the public test API that examples/flows/public-api-smoke.flow.yaml uses. */
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

export const EXAMPLE_FILE = 'examples/flows/public-api-smoke.flow.yaml';

/** The example flow's YAML; tests run from the repository root. */
export function exampleFlowSource(): Promise<string> {
  return readFile(resolve(process.cwd(), EXAMPLE_FILE), 'utf8');
}

/** Answers the three requests the example flow makes, plus /whoami for secret tests. */
export async function startFakePublicApi(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && url.pathname === '/posts') return json(201, { id: 101, ...(JSON.parse(body || '{}') as object) });
      if (url.pathname === '/users/1') return json(200, { id: 1, email: 'Sincere@april.biz' });
      if (url.pathname === '/posts' && url.searchParams.get('userId') === '1') return json(200, [{ userId: 1, id: 1 }]);
      if (url.pathname === '/whoami') return json(200, { token: req.headers['x-token'] });
      json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
