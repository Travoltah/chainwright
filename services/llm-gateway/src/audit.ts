/**
 * The audit log (ADR 0023): one JSON line per call in `<data dir>/audit/<UTC date>.jsonl`. It records the request
 * and the reply exactly as the provider saw them, so personal data appears only as placeholders (ADR 0022).
 * Files older than `keepDays` are deleted at startup and once a day.
 */
import { appendFile, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { LlmRequest } from '@chainwright/llm';

export interface AuditSettings {
  /** Default true when the gateway has a data directory. */
  enabled?: boolean;
  /** Record prompts and replies (redacted). With false, only who, what, when and how much. Default true. */
  content?: boolean;
  /** Delete files older than this many days. Default 30. */
  keepDays?: number;
}

export interface AuditEntry {
  time: string;
  id: string;
  project: string;
  task: string;
  provider?: string;
  model?: string;
  status: number;
  inputTokens?: number;
  outputTokens?: number;
  ms: number;
  cached?: boolean;
  error?: string;
  redacted?: Record<string, number>;
  /** The catalogue name of the model. */
  modelName?: string;
  /** US dollars, when the model has a price. */
  cost?: number;
  /** What the provider was sent, after redaction. `replay` data is left out. */
  request?: { system: string; messages: { role: string; content: string }[]; json?: string; maxTokens?: number; effort?: string };
  /** The provider's reply, before values were put back. */
  reply?: { text: string; stop: string };
}

export interface AuditLog {
  write(entry: AuditEntry): Promise<void>;
  /** Deletes files older than keepDays. */
  prune(now?: Date): Promise<void>;
  readonly content: boolean;
  readonly dir: string;
}

export const DEFAULT_KEEP_DAYS = 30;

/** The parts of a (redacted) request worth keeping. */
export function auditRequest(r: LlmRequest): NonNullable<AuditEntry['request']> {
  return {
    system: r.system,
    messages: r.messages.map((m) => ({ role: m.role, content: m.content })),
    ...(r.json ? { json: r.json.name } : {}),
    ...(r.maxTokens !== undefined ? { maxTokens: r.maxTokens } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
  };
}

export async function createAuditLog(dir: string, settings: AuditSettings = {}): Promise<AuditLog> {
  await mkdir(dir, { recursive: true });
  const keepDays = settings.keepDays ?? DEFAULT_KEEP_DAYS;
  const content = settings.content ?? true;
  let writing = Promise.resolve();
  return {
    content,
    dir,
    write(entry) {
      const line = `${JSON.stringify(content ? entry : { ...entry, request: undefined, reply: undefined })}\n`;
      const file = join(dir, `${entry.time.slice(0, 10)}.jsonl`);
      const next = writing.then(() => appendFile(file, line, { mode: 0o600 }));
      writing = next.catch(() => undefined);
      return next;
    },
    async prune(now = new Date()) {
      const cutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString().slice(0, 10);
      for (const name of await readdir(dir)) {
        const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
        if (m && (m[1] ?? '') < cutoff) await rm(join(dir, name), { force: true });
      }
    },
  };
}
