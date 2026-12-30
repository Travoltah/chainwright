/**
 * ClickHouse over its HTTP interface (ADR 0064): commands, inserts as JSONEachRow, and queries. No client library: the
 * API needs these three kinds of request. The password goes in a header, never in the address.
 */
import type { ClickHouseSettings } from '../config.js';

/** Why a request failed. `refused` means ClickHouse turned down the rows themselves (400 or 413): retrying them as they are will not help. */
export class ClickHouseError extends Error {
  constructor(
    message: string,
    /** The HTTP status; undefined when ClickHouse could not be reached. */
    readonly status: number | undefined,
  ) {
    super(message);
    this.name = 'ClickHouseError';
  }

  get refused(): boolean {
    return this.status === 400 || this.status === 413;
  }
}

export class ClickHouse {
  constructor(
    private readonly settings: ClickHouseSettings,
    private readonly timeoutMs = 15_000,
  ) {}

  /** Where ClickHouse is, without the password, for messages. */
  describe(): string {
    const s = this.settings;
    return `${s.user}@${s.host}:${s.port}/${s.database}`;
  }

  private async send(params: Record<string, string>, body: string): Promise<string> {
    const s = this.settings;
    const url = new URL(`${s.tls ? 'https' : 'http'}://${s.host}:${s.port}/`);
    url.searchParams.set('database', s.database);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'X-ClickHouse-User': s.user, 'X-ClickHouse-Key': s.password, 'content-type': 'text/plain; charset=utf-8' },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const why = err instanceof Error && err.name === 'TimeoutError' ? `no answer within ${this.timeoutMs / 1000} s` : err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
      throw new ClickHouseError(`ClickHouse at ${this.describe()} could not be reached: ${why}.`, undefined);
    }
    const text = await res.text();
    if (!res.ok) {
      const said = text.trim().split('\n')[0]?.slice(0, 400) ?? '';
      const hint = res.status === 401 || res.status === 403 || /Authentication failed|AUTHENTICATION_FAILED/.test(text) ? ' Check CW_CLICKHOUSE_USER and CW_CLICKHOUSE_PASSWORD.' : /UNKNOWN_DATABASE|Database .* does not exist/.test(text) ? ' Create the database, or set CW_CLICKHOUSE_DATABASE to one that exists.' : '';
      throw new ClickHouseError(`ClickHouse at ${this.describe()} answered ${res.status}: ${said}${hint}`, res.status);
    }
    return text;
  }

  /** Runs a statement that returns nothing, such as CREATE TABLE. */
  async command(statement: string): Promise<void> {
    await this.send({}, statement);
  }

  /** Inserts rows as JSONEachRow. Times may be ISO 8601 strings. */
  async insert(table: string, rows: readonly object[]): Promise<void> {
    if (rows.length === 0) return;
    await this.send({ query: `INSERT INTO ${table} FORMAT JSONEachRow`, date_time_input_format: 'best_effort' }, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  }

  /**
   * Runs a SELECT and returns its rows. Values go in `params`, used in the SELECT as `{name:Type}`, so nothing from a
   * request is ever written into the SQL.
   */
  async query<T>(select: string, params: Record<string, string | number> = {}): Promise<T[]> {
    const named = Object.fromEntries(Object.entries(params).map(([k, v]) => [`param_${k}`, String(v)]));
    const text = await this.send({ ...named, output_format_json_quote_64bit_integers: '0' }, `${select} FORMAT JSONEachRow`);
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as T);
  }
}
