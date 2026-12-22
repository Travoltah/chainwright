#!/usr/bin/env node
/** cw-mcp-http: the Chainwright MCP server over Streamable HTTP, for a team (ADR 0046). The `mcp` Compose service. */
import { createMcpHttpServer, MCP_PATH } from './http.js';
import { readHttpSettings, SettingsError } from './settings.js';

try {
  const settings = readHttpSettings(process.env);
  const mcp = createMcpHttpServer(settings, { onerror: (err) => console.error(`cw-mcp-http: ${err.message}`) });
  mcp.server.listen(settings.port, settings.host, () => {
    console.log(`cw-mcp-http: serving Chainwright at ${settings.apiUrl} on http://${settings.host}:${settings.port}${MCP_PATH}`);
  });
  const stop = (): void => {
    void mcp.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (err) {
  console.error(`cw-mcp-http: ${err instanceof SettingsError ? err.message : String(err)}`);
  process.exit(1);
}
