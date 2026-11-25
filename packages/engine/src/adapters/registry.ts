import type { Channel } from '@chainwright/flow-schema';
import { DbAdapter, type DatabaseConfig, type SqlDriverFactory } from './db.js';
import { HttpAdapter } from './http.js';
import { createPostgresDriver } from './postgres.js';
import type { ChannelAdapter } from './types.js';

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

  /** Closes every adapter (database pools and similar). Safe to call more than once. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.adapters.values()].map((a) => a.close?.()));
  }
}

export interface DefaultAdapterOptions {
  /** Named database connections from the environment file's databases: section. */
  databases?: Record<string, DatabaseConfig>;
  /** Secrets, used to look up database passwords. */
  secrets?: Record<string, string>;
  /** Override the SQL driver (tests). Defaults to Postgres. */
  sqlDriverFactory?: SqlDriverFactory;
}

/** Adapters available in this build: API and Database. Others arrive per the roadmap (docs/roadmap.md). */
export function createDefaultAdapters(options: DefaultAdapterOptions = {}): AdapterRegistry {
  return new AdapterRegistry()
    .register(new HttpAdapter())
    .register(new DbAdapter(options.databases ?? {}, options.secrets ?? {}, options.sqlDriverFactory ?? createPostgresDriver));
}
