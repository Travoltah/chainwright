/**
 * Adapters kept alive between steps on one worker, so a run's browser session survives from one web step to
 * the next (ADR 0017, decision 7). Other channels create adapters per step and do not use the pool.
 */
import type { AdapterRegistry, Evidence, RunEnding } from '@chainwright/engine';

interface Entry {
  adapters: AdapterRegistry;
  lastUsed: number;
}

export class AdapterPool {
  private readonly entries = new Map<string, Entry>();
  private readonly sweeper: NodeJS.Timeout;

  /** @param idleMs Close a run's adapters after this long without a step (default 30 minutes). */
  constructor(private readonly idleMs = 30 * 60_000) {
    this.sweeper = setInterval(() => void this.sweep(), Math.min(60_000, idleMs));
    this.sweeper.unref();
  }

  get(runFlowId: string, create: () => AdapterRegistry): AdapterRegistry {
    let entry = this.entries.get(runFlowId);
    if (!entry) {
      entry = { adapters: create(), lastUsed: Date.now() };
      this.entries.set(runFlowId, entry);
    }
    entry.lastUsed = Date.now();
    return entry.adapters;
  }

  has(runFlowId: string): boolean {
    return this.entries.has(runFlowId);
  }

  /**
   * Ends the run's per-run state (the browser) and closes its adapters. Returns the run's recordings (browser videos
   * and traces, ADR 0037) that `ending` says to keep.
   */
  async end(runFlowId: string, ending?: RunEnding): Promise<Evidence[]> {
    const entry = this.entries.get(runFlowId);
    if (!entry) return [];
    this.entries.delete(runFlowId);
    try {
      return await entry.adapters.endRun(runFlowId, ending);
    } finally {
      await entry.adapters.close();
    }
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.allSettled([...this.entries.keys()].map(async (id) => await this.end(id)));
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      // Recordings of a run whose workflow stopped asking for it are dropped.
      if (now - entry.lastUsed > this.idleMs) await this.end(id).catch(() => undefined);
    }
  }
}
