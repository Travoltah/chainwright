/**
 * The MCP server's only way to Chainwright: the public /v1 API, called with the caller's own token (ADR 0046).
 * Roles, project limits and masking are the API's; this client adds none and removes none.
 */

/** A failed API call, with the API's plain message (which already says how to fix it). */
export class ApiCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ApiCallError';
  }
}

export interface ApiClientOptions {
  /** The API's address, for example http://127.0.0.1:3000. */
  url: string;
  /** An API token (cwt_...) or a sign-in token. Sent only to `url`. */
  token: string;
  /** For tests. */
  fetch?: typeof fetch;
  /** How long one call may take; default 30 seconds. */
  timeoutMs?: number;
  /** Where the token came from, for the message when the API refuses it; default CW_TOKEN (stdio). */
  tokenSource?: string;
}

export type Query = Record<string, string | string[] | number | undefined>;

/** Tells the API which client made the call, so runs started here record `trigger: "mcp"` (ADR 0046). */
export const CLIENT_HEADER = 'x-chainwright-client';

export class ApiClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ApiClientOptions) {
    this.base = options.url.replace(/\/+$/, '');
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  get<T>(path: string, query: Query = {}): Promise<T> {
    return this.call<T>('GET', path + queryString(query));
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.call<T>('POST', path, body);
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.token}`,
      accept: 'application/json',
      [CLIENT_HEADER]: 'mcp',
    };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(this.timeoutMs) };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/v1${path}`, init);
    } catch (err) {
      const why = err instanceof Error && err.name === 'TimeoutError' ? `no answer within ${Math.round(this.timeoutMs / 1000)} seconds` : causeOf(err);
      throw new ApiCallError(`Could not reach the Chainwright API at ${this.base} (${why}). Check CW_API_URL and that the API is running.`, 0, 'unreachable');
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text === '' ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (res.ok) return parsed as T;
    const error = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    const code = typeof error?.code === 'string' ? error.code : `http_${res.status}`;
    let message = typeof error?.message === 'string' ? error.message : `The Chainwright API answered ${res.status} ${res.statusText}.`;
    if (res.status === 401) message = `The Chainwright API refused the token: ${message} Give the MCP server a valid API token (${this.options.tokenSource ?? 'CW_TOKEN'}).`;
    throw new ApiCallError(message, res.status, code);
  }
}

function queryString(query: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) params.append(key, String(v));
  }
  const s = params.toString();
  return s === '' ? '' : `?${s}`;
}

function causeOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
  if (typeof cause?.code === 'string') return cause.code;
  if (typeof cause?.message === 'string') return cause.message;
  return err.message;
}

/** A path segment from a caller's value (a project slug or id, a run id). */
export const seg = (value: string): string => encodeURIComponent(value.trim());
