/**
 * Follows runs that execute in another process (Temporal workers, or another API instance): Postgres NOTIFY on
 * RUN_EVENTS_CHANNEL after every stored step and result, plus a check every 2 seconds in case a notification is
 * missed or the listening connection is down (build plan slice 2.5).
 */
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { RUN_EVENTS_CHANNEL } from '@chainwright/runs';
import pg from 'pg';
import type { ApiConfig } from '../config.js';
import { API_CONFIG } from '../injection.js';

const POLL_MS = 2_000;

@Injectable()
export class RunWatcher implements OnModuleDestroy {
  private readonly logger = new Logger('RunWatcher');
  private readonly listeners = new Map<string, Set<() => void>>();
  private client: pg.Client | undefined;
  private connecting: Promise<void> | undefined;
  private closed = false;

  constructor(@Inject(API_CONFIG) private readonly config: ApiConfig) {}

  /** Calls `changed` when the run's stored events may have changed. Call the returned function to stop. */
  watch(runId: string, changed: () => void): () => void {
    void this.listen();
    const set = this.listeners.get(runId) ?? new Set();
    set.add(changed);
    this.listeners.set(runId, set);
    const timer = setInterval(changed, POLL_MS);
    return () => {
      clearInterval(timer);
      set.delete(changed);
      if (set.size === 0) this.listeners.delete(runId);
    };
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => undefined);
  }

  private listen(): Promise<void> {
    if (this.client || this.closed) return Promise.resolve();
    this.connecting ??= (async () => {
      const db = this.config.db;
      const client = new pg.Client({
        host: db.host,
        port: db.port,
        user: db.user,
        password: db.password,
        database: db.database,
        application_name: 'chainwright-api-events',
      });
      client.on('notification', (msg) => {
        if (msg.channel !== RUN_EVENTS_CHANNEL || !msg.payload) return;
        for (const changed of this.listeners.get(msg.payload) ?? []) changed();
      });
      client.on('error', () => {
        // Polling keeps streams working; the next watch() reconnects.
        if (this.client === client) this.client = undefined;
      });
      try {
        await client.connect();
        await client.query(`LISTEN ${RUN_EVENTS_CHANNEL}`);
        if (this.closed) await client.end();
        else this.client = client;
      } catch (e) {
        this.logger.warn(`Cannot listen for run events (${(e as Error).message}); live streams check every ${POLL_MS / 1000} seconds instead.`);
        await client.end().catch(() => undefined);
      }
    })().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }
}
