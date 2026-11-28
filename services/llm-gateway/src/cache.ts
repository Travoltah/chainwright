/**
 * Response cache (ADR 0023): an identical request to the same route, for the same project, within the time limit
 * gets the stored answer without a provider call. Off unless the gateway file turns it on. Keys and stored
 * answers are the redacted forms, so the cache holds placeholders, not personal data. Only complete answers
 * (stop `end`) are kept.
 */
import { createHash } from 'node:crypto';
import type { LlmClient, LlmRequest, LlmResponse } from '@chainwright/llm';

export interface CacheSettings {
  /** Default false. */
  enabled?: boolean;
  /** How long an answer is reused. Default 3600. */
  ttlSeconds?: number;
  /** Most answers kept; the least recently used goes first. Default 500. */
  maxEntries?: number;
}

export interface ResponseCache {
  key(project: string, client: LlmClient, request: LlmRequest): string;
  get(key: string, now?: number): LlmResponse | undefined;
  set(key: string, response: LlmResponse, now?: number): void;
  readonly size: number;
}

export const DEFAULT_TTL_SECONDS = 3600;
export const DEFAULT_MAX_ENTRIES = 500;

export function createCache(settings: CacheSettings = {}): ResponseCache {
  const ttl = (settings.ttlSeconds ?? DEFAULT_TTL_SECONDS) * 1000;
  const max = settings.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const entries = new Map<string, { response: LlmResponse; expires: number }>();
  return {
    key: (project, client, request) =>
      createHash('sha256')
        .update(JSON.stringify([project, client.provider, client.label, client.model, request]))
        .digest('hex'),
    get(key, now = Date.now()) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      if (hit.expires <= now) return undefined;
      entries.set(key, hit); // most recently used last
      return hit.response;
    },
    set(key, response, now = Date.now()) {
      if (response.stop !== 'end') return;
      entries.delete(key);
      entries.set(key, { response, expires: now + ttl });
      while (entries.size > max) entries.delete(entries.keys().next().value as string);
    },
    get size() {
      return entries.size;
    },
  };
}
