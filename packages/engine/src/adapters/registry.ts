import type { Channel } from '@chainwright/flow-schema';
import { DbAdapter, type DatabaseConfig, type SqlDriverFactory } from './db.js';
import { HttpAdapter } from './http.js';
import { createMysqlDriver } from './mysql.js';
import { createOracleDriver } from './oracle.js';
import { createPostgresDriver } from './postgres.js';
import { createSqlServerDriver } from './sqlserver.js';
import type { ChannelAdapter, Evidence, RunEnding } from './types.js';
import { SmsAdapter, type SmsConfig } from './sms.js';
import { MobileAdapter, type MobileConfig } from './mobile.js';
import { PerfAdapter, type PerfConfig } from './perf.js';
import { UssdAdapter, type UssdConfig } from './ussd.js';
import { parseWebConfig, WebAdapter, type WebConfig } from './web.js';

/** Maps each channel to the adapter that drives it. */
export class AdapterRegistry {
  private readonly adapters = new Map<Channel, ChannelAdapter>();

  register(adapter: ChannelAdapter): this {
    this.adapters.set(adapter.channel, adapter);
    return this;
  }

  get(channel: Channel): ChannelAdapter | undefined {
    return this.adapters.get(channel);
  }

  channels(): Channel[] {
    return [...this.adapters.keys()];
  }

  /**
   * Ends one run's state in every adapter (e.g. closes its browser session) and returns the run evidence they kept
   * (browser videos and traces). Without `ending`, adapters keep what they recorded as if the run had not passed.
   */
  async endRun(runId: string, ending?: RunEnding): Promise<Evidence[]> {
    const ended = await Promise.allSettled([...this.adapters.values()].map((a) => a.endRun?.(runId, ending)));
    return ended.flatMap((r) => (r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []));
  }

  /** Closes every adapter (database pools, browsers and similar). Safe to call more than once. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.adapters.values()].map((a) => a.close?.()));
  }
}

/** The driver a connection names: Postgres (the default), MySQL, SQL Server or Oracle. */
export const createSqlDriver: SqlDriverFactory = (config, password) => {
  if (config.driver === 'mysql') return createMysqlDriver(config, password);
  if (config.driver === 'sqlserver') return createSqlServerDriver(config, password);
  if (config.driver === 'oracle') return createOracleDriver(config, password);
  return createPostgresDriver(config, password);
};

export interface DefaultAdapterOptions {
  /** Named database connections from the environment file's databases: section. */
  databases?: Record<string, DatabaseConfig>;
  /** Secrets, used to look up database passwords. */
  secrets?: Record<string, string>;
  /** Override the SQL driver (tests). Defaults to the driver each connection names (Postgres, MySQL, SQL Server or Oracle). */
  sqlDriverFactory?: SqlDriverFactory;
  /** Browser settings from the environment file's web: section. */
  web?: WebConfig;
  /** The USSD application from the environment file's ussd: section (ADR 0044). Without it, USSD steps say to add one. */
  ussd?: UssdConfig;
  /** The SMS inbox from the environment file's sms: section (ADR 0045). Without it, SMS steps say to add one. */
  sms?: SmsConfig;
  /** The Appium server and app from the environment file's mobile: section (ADR 0061). Without it, mobile steps say to add one. */
  mobile?: MobileConfig;
  /** The hosts and limits for load tests from the environment file's perf: section (ADR 0063). Without it, perf steps say to add one. */
  perf?: PerfConfig;
}

/**
 * Adapters available in this build: API, Database, Web, USSD, SMS, Mobile and Performance (k6). Others arrive per the roadmap (docs/roadmap.md).
 * Nothing is opened until a step needs it: no database connection or browser starts for flows that do not use them.
 */
export function createDefaultAdapters(options: DefaultAdapterOptions = {}): AdapterRegistry {
  return new AdapterRegistry()
    .register(new HttpAdapter())
    .register(new DbAdapter(options.databases ?? {}, options.secrets ?? {}, options.sqlDriverFactory ?? createSqlDriver))
    .register(new WebAdapter(options.web ?? parseWebConfig({})))
    .register(new UssdAdapter(options.ussd))
    .register(new SmsAdapter(options.sms, options.secrets ?? {}))
    .register(new MobileAdapter(options.mobile, options.secrets ?? {}))
    .register(new PerfAdapter(options.perf));
}
