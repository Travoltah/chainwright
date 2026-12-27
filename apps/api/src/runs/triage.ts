/**
 * Triage of failed runs (build plan 12.5, ADR 0048 section 6). RunTriager looks for finished runs not yet triaged,
 * whichever executor ran them, and classifies each failing test (`triageRun`): by rules first, then, with
 * CW_GATEWAY_URL set, through the LLM gateway's `triage` route (12.5b), which redacts, budgets and logs the call for
 * the run's project. The answers come back with the run (`triage` in GET /v1/runs/:runId). Triage runs after the
 * result is final and never changes it.
 */
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { GatewayClient } from '@chainwright/llm';
import { triageRun, type TriageModel } from '@chainwright/runs';
import type { TriageCategory } from '@chainwright/store';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import { API_CONFIG, DATABASE } from '../injection.js';

/** How long one triage call may take; the gateway may wait for a slow model. */
const TRIAGE_TIMEOUT_MS = 60_000;

/** The triage of one failing test, as the API returns it with the run. */
export interface TriageView {
  /** The test: its flow file, or its flow id when it has none. */
  test: string;
  /** Its first failing step. */
  stepId: string;
  /** product_bug, test_needs_update, environment or flaky; null when nothing classified it. */
  category: TriageCategory | null;
  confidence: number | null;
  summary: string;
  evidence: string[];
  nextStep: string | null;
  /** rule, model, or none. */
  source: 'rule' | 'model' | 'none';
  /** The rule that classified it, when one did. */
  rule: string | null;
}

/** The run's triage: null until it has been triaged, then one entry per failing test (none when nothing failed). */
export async function runTriage(db: Db, run: { id: string; triaged_at: Date | null }): Promise<TriageView[] | null> {
  if (!run.triaged_at) return null;
  const rows = await db.selectFrom('run_triage').selectAll().where('run_id', '=', run.id).orderBy('created_at').orderBy('test').execute();
  return rows.map((r) => ({
    test: r.test,
    stepId: r.step_id,
    category: r.category,
    confidence: r.confidence,
    summary: r.summary,
    evidence: r.evidence,
    nextStep: r.next_step,
    source: r.source,
    rule: r.rule,
  }));
}

@Injectable()
export class RunTriager implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('RunTriager');
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(ConnectorOutbox) private readonly outbox: ConnectorOutbox,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  /** The triage model for a project: the gateway, when the API has one (CW_GATEWAY_URL). */
  private modelFor(project: { slug: string }): TriageModel | undefined {
    const url = this.config.gatewayUrl;
    if (!url) return undefined;
    const token = process.env['CW_GATEWAY_TOKEN'];
    return new GatewayClient({ url, ...(token ? { token } : {}), project: project.slug, timeoutMs: TRIAGE_TIMEOUT_MS });
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.sweeping ??= this.triageFinishedRuns()
        .catch((err: unknown) => this.logger.warn(`Triaging runs failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** Triages finished runs that are not triaged yet, oldest first; a run that did not fail is only marked. */
  async triageFinishedRuns(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .select('id')
      .where('triaged_at', 'is', null)
      .where('finished_at', 'is not', null)
      .orderBy('finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      try {
        await triageRun(this.db, r.id, { model: (project) => this.modelFor(project) });
      } catch (err) {
        // One run that cannot be triaged must not hold up the others; it is marked so it is not tried forever.
        this.logger.warn(`Triaging run ${r.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        await this.db.updateTable('runs').set({ triaged_at: new Date() }).where('id', '=', r.id).execute();
      }
    }
  }
}
