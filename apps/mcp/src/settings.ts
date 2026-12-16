/** The MCP server's settings, from its environment (ADR 0046). The token is never logged. */
import type { ApiClientOptions } from './api-client.js';

export const DEFAULT_API_URL = 'http://127.0.0.1:3000';

/** A setting that is missing or wrong, with a message that says how to fix it. */
export class SettingsError extends Error {
  override readonly name = 'SettingsError';
}

export function readSettings(env: NodeJS.ProcessEnv): ApiClientOptions {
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
  const token = (env['CW_TOKEN'] ?? '').trim();
  if (!token) {
    throw new SettingsError(
      'CW_TOKEN is not set. Create an API token (POST /v1/tokens, or ask an admin; a Runner token limited to one project is enough) and set CW_TOKEN in the MCP client\'s configuration for this server.',
    );
  }
  return { url: parsed.origin + parsed.pathname.replace(/\/+$/, ''), token };
}
