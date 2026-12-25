/**
 * Element fingerprints in the control plane (build plan 12.2, ADR 0048). Each passing web step's fingerprints replace
 * the ones stored for the same project, flow file, step and action, so the table always holds the latest picture of
 * every element the project's web steps use. Healing (12.3) reads them; with an embedding model (12.3c) the
 * fingerprint's name also gets a vector, kept until the fingerprint changes.
 */
import { cosine, type ElementFingerprint, type Healer } from '@chainwright/engine';
import type { Db } from '@chainwright/store';
import { rejectedFixes } from './proposals.js';
import { sql } from 'kysely';

/** Names longer than this are cut before they are embedded (the gateway takes at most 2,000 characters a text). */
const EMBED_TEXT_LIMIT = 500;

export interface FingerprintPlace {
  runId: string;
  /** The flow file the step belongs to; steps of flows without a file have no fingerprints. */
  file: string | null;
  stepId: string;
}

/**
 * Stores a passing step's fingerprints, one row per action, replacing older ones. A stored embedding is kept while
 * the fingerprint is unchanged and dropped when it changes, so it never describes an older element. Returns how many
 * were stored.
 */
export async function saveFingerprints(db: Db, place: FingerprintPlace, fingerprints: readonly ElementFingerprint[] | undefined): Promise<number> {
  if (!place.file || !fingerprints?.length) return 0;
  const run = await db.selectFrom('runs').select(['project_id', 'environment_name']).where('id', '=', place.runId).executeTakeFirst();
  if (!run) return 0;
  // A step that ran its action twice (not possible today, but cheap to guard) keeps the last fingerprint.
  const byAction = new Map(fingerprints.map((f) => [f.action, f]));
  const file = place.file;
  const rows = [...byAction.values()].map(({ picture, ...fingerprint }) => ({
    project_id: run.project_id,
    flow_file: file,
    step_id: place.stepId,
    action_index: fingerprint.action,
    fingerprint: JSON.stringify(fingerprint),
    picture: picture ?? null,
    run_id: place.runId,
    environment: run.environment_name,
  }));
  await db
    .insertInto('element_fingerprints')
    .values(rows)
    .onConflict((oc) =>
      oc.constraint('element_fingerprints_place').doUpdateSet({
        embedding: sql`case when element_fingerprints.fingerprint = excluded.fingerprint then element_fingerprints.embedding end`,
        embedding_model: sql`case when element_fingerprints.fingerprint = excluded.fingerprint then element_fingerprints.embedding_model end`,
        fingerprint: (eb) => eb.ref('excluded.fingerprint'),
        picture: (eb) => eb.ref('excluded.picture'),
        run_id: (eb) => eb.ref('excluded.run_id'),
        environment: (eb) => eb.ref('excluded.environment'),
        captured_at: sql<Date>`now()`,
      }),
    )
    .execute();
  return rows.length;
}

/**
 * Turns text into vectors: the LLM gateway's `POST /v1/embed` (`GatewayClient` in @chainwright/llm fits). An error
 * with code `not_configured` means the gateway has no embedding model.
 */
export interface TextEmbedder {
  embed(request: { task: 'heal'; inputs: string[] }): Promise<{ vectors: number[][]; model: string }>;
}

/**
 * The healer of a project's runs (ADR 0048): it reads the fingerprints its earlier passing runs stored. With an
 * embedder it also compares names by meaning (build plan 12.3c), and stores the fingerprint's vector with its model,
 * so later heals of the same element embed only the page's names.
 */
export class StoredFingerprints implements Healer {
  /** Set when the gateway has no embedding model, so the rest of the run does not ask again. */
  private noModel = false;

  constructor(
    private readonly db: Db,
    private readonly projectId: string,
    private readonly embedder?: TextEmbedder,
  ) {}

  async similarity(place: { file: string; stepId: string; action: number }, fingerprint: ElementFingerprint, names: readonly string[]): Promise<number[] | undefined> {
    if (!this.embedder || this.noModel || !fingerprint.name || names.length === 0) return undefined;
    const row = await this.db
      .selectFrom('element_fingerprints')
      .select(['id', 'embedding_model', sql<string>`captured_at::text`.as('stamp'), sql<string | null>`embedding::text`.as('vector')])
      .where('project_id', '=', this.projectId)
      .where('flow_file', '=', place.file)
      .where('step_id', '=', place.stepId)
      .where('action_index', '=', place.action)
      .executeTakeFirst();
    const stored = row?.vector ? (JSON.parse(row.vector) as number[]) : undefined;
    const inputs = names.map((n) => n.slice(0, EMBED_TEXT_LIMIT));
    let answer: { vectors: number[][]; model: string };
    try {
      answer = await this.embedder.embed({ task: 'heal', inputs: stored ? inputs : [fingerprint.name, ...inputs] });
    } catch (e) {
      if ((e as { code?: unknown }).code === 'not_configured') {
        this.noModel = true;
        return undefined;
      }
      throw e;
    }
    let mine: number[] | undefined;
    let theirs = answer.vectors;
    if (!stored) {
      [mine, ...theirs] = answer.vectors;
    } else if (row?.embedding_model === answer.model) {
      mine = stored;
    } else {
      // The stored vector came from another model, which cannot be compared with this one's: make a new one.
      mine = (await this.embedder.embed({ task: 'heal', inputs: [fingerprint.name] })).vectors[0];
    }
    if (!mine || theirs.length !== names.length) return undefined;
    if (row && (!stored || row.embedding_model !== answer.model)) {
      // Only while the row still holds the fingerprint that was embedded: a newer passing run may have replaced it.
      await this.db
        .updateTable('element_fingerprints')
        .set({ embedding: sql<string>`${JSON.stringify(mine)}::vector`, embedding_model: answer.model })
        .where('id', '=', row.id)
        // Compared as text: a JavaScript Date would drop the timestamp's microseconds.
        .where(sql<boolean>`captured_at = ${row.stamp}::timestamptz`)
        .execute();
    }
    const vector = mine;
    return theirs.map((v) => Math.max(0, cosine(vector, v)));
  }

  /** The fixes people rejected for this action (build plan 12.4): they are neither proposed again nor used. */
  rejected(place: { file: string; stepId: string; action: number }): Promise<string[]> {
    return rejectedFixes(this.db, this.projectId, place);
  }

  async fingerprint(place: { file: string; stepId: string; action: number }): Promise<ElementFingerprint | undefined> {
    const row = await this.db
      .selectFrom('element_fingerprints')
      .select('fingerprint')
      .where('project_id', '=', this.projectId)
      .where('flow_file', '=', place.file)
      .where('step_id', '=', place.stepId)
      .where('action_index', '=', place.action)
      .executeTakeFirst();
    return row ? (row.fingerprint as unknown as ElementFingerprint) : undefined;
  }
}
