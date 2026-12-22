/** The MCP server's settings, from its environment (ADR 0046). The token is never logged. */
import type { ApiClientOptions } from './api-client.js';

export const DEFAULT_API_URL = 'http://127.0.0.1:3000';

/** A setting that is missing or wrong, with a message that says how to fix it. */
export class SettingsError extends Error {
  override readonly name = 'SettingsError';
}

/** The API's address from CW_API_URL, checked: http or https, with no credentials in it. */
export function readApiUrl(env: NodeJS.ProcessEnv): string {
  const url = (env['CW_API_URL'] ?? '').trim() || DEFAULT_API_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SettingsError(`CW_API_URL is not an address: "${url}". Set it to the Chainwright API, for example ${DEFAULT_API_URL}.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SettingsError(`CW_API_URL must start with http:// or https://, not ${parsed.protocol}//.`);
  }
  if (parsed.username || parsed.password) {
    throw new SettingsError('CW_API_URL must not contain a user name or password. Put the API token in CW_TOKEN.');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/** stdio: the API's address and the one token this server acts with. */
export function readSettings(env: NodeJS.ProcessEnv): ApiClientOptions {
  const url = readApiUrl(env);
  const token = (env['CW_TOKEN'] ?? '').trim();
  if (!token) {
    throw new SettingsError(
      'CW_TOKEN is not set. Create an API token (POST /v1/tokens, or ask an admin; a Runner token limited to one project is enough) and set CW_TOKEN in the MCP client\'s configuration for this server.',
    );
  }
  return { url, token };
}

/** Streamable HTTP (ADR 0046): where to listen and which web pages may call it. Each caller sends its own token. */
export interface HttpSettings {
  apiUrl: string;
  host: string;
  port: number;
  /** Origins (for example https://claude.ai) whose pages may call the server; requests from any other origin are refused. */
  allowedOrigins: string[];
}

export const DEFAULT_MCP_PORT = 8073;

export function readHttpSettings(env: NodeJS.ProcessEnv): HttpSettings {
  const apiUrl = readApiUrl(env);
  const host = (env['CW_MCP_HOST'] ?? '').trim() || '127.0.0.1';
  const portText = (env['CW_MCP_PORT'] ?? '').trim() || String(DEFAULT_MCP_PORT);
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SettingsError(`CW_MCP_PORT must be a port number from 1 to 65535, not "${portText}".`);
  }
  const allowedOrigins: string[] = [];
  for (const entry of (env['CW_MCP_ALLOWED_ORIGINS'] ?? '').split(',').map((o) => o.trim()).filter(Boolean)) {
    let origin: URL;
    try {
      origin = new URL(entry);
    } catch {
      throw new SettingsError(`CW_MCP_ALLOWED_ORIGINS has "${entry}", which is not an origin. List origins like https://claude.ai, separated by commas.`);
    }
    if (origin.origin === 'null' || origin.pathname !== '/' || origin.search || origin.hash) {
      throw new SettingsError(`CW_MCP_ALLOWED_ORIGINS has "${entry}". List origins only (scheme, host and port), like https://claude.ai.`);
    }
    allowedOrigins.push(origin.origin);
  }
  return { apiUrl, host, port, allowedOrigins };
}
