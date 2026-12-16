#!/usr/bin/env node
/** cw-mcp: the Chainwright MCP server over stdio, for an AI assistant on this machine (ADR 0046). */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ApiClient } from './api-client.js';
import { createChainwrightServer } from './server.js';
import { readSettings, SettingsError } from './settings.js';

try {
  const settings = readSettings(process.env);
  const api = new ApiClient(settings);
  // Logs go to stderr only: stdout carries the protocol.
  serveStdio(() => createChainwrightServer(api), { onerror: (err) => process.stderr.write(`cw-mcp: ${err.message}\n`) });
  process.stderr.write(`cw-mcp: serving Chainwright at ${settings.url} over stdio\n`);
} catch (err) {
  process.stderr.write(`cw-mcp: ${err instanceof SettingsError ? err.message : String(err)}\n`);
  process.exit(1);
}
