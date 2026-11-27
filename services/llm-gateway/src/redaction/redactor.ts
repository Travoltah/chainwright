/**
 * Replaces PII in an outgoing request with placeholders and puts the values back into the answer (ADR 0022).
 *
 * Placeholders are `[KIND_xxxxxx]`, where xxxxxx comes from a keyed hash of the value: the same value gets the
 * same placeholder in every request, so a retry that resends earlier turns, and prompt caching, still line up.
 * The key never leaves the gateway, so the provider cannot work back from a placeholder to a short value
 * such as a phone number.
 */
import { createHmac } from 'node:crypto';
import type { LlmMessage, LlmRequest } from '@chainwright/llm';
import { findPii, PII_KINDS, type PiiKind } from './detectors.js';

export interface RedactionSettings {
  /** Default true. */
  enabled?: boolean;
  /** Kinds not to redact. */
  disable?: PiiKind[];
  /** Exact values never redacted (for example public test numbers). */
  allow?: string[];
}

export interface Redacted {
  request: LlmRequest;
  /** How many distinct values of each kind were replaced. */
  counts: Partial<Record<PiiKind, number>>;
  /** Puts the values back into an answer. `json`: the answer is JSON text, so values are escaped for a JSON string. */
  restore(text: string, json: boolean): string;
}

export interface Redactor {
  readonly kinds: readonly PiiKind[];
  redact(request: LlmRequest): Redacted;
}

const PLACEHOLDER = /\[(EMAIL|PHONE|CARD|ACCOUNT|NATIONAL_ID|NAME)_([0-9a-f]{6,16})\]/g;

export function createRedactor(key: string, settings: RedactionSettings = {}): Redactor {
  const kinds = settings.enabled === false ? [] : PII_KINDS.filter((k) => !(settings.disable ?? []).includes(k));
  const allow = new Set(settings.allow ?? []);

  return {
    kinds,
    redact(request) {
      if (kinds.length === 0) return { request, counts: {}, restore: (t) => t };
      const byTag = new Map<string, string>();
      const byValue = new Map<string, string>();
      const counts: Partial<Record<PiiKind, number>> = {};

      const tagFor = (kind: PiiKind, value: string): string => {
        const known = byValue.get(`${kind}\u0000${value}`);
        if (known) return known;
        const hash = createHmac('sha256', key).update(`${kind}\u0000${value}`).digest('hex');
        // A longer hash on the (very unlikely) chance two values in one request share the short one.
        let tag = '';
        for (let len = 6; len <= 16; len += 2) {
          tag = `[${kind.toUpperCase()}_${hash.slice(0, len)}]`;
          const other = byTag.get(tag);
          if (other === undefined || other === value) break;
        }
        byTag.set(tag, value);
        byValue.set(`${kind}\u0000${value}`, tag);
        counts[kind] = (counts[kind] ?? 0) + 1;
        return tag;
      };

      const scrub = (text: string): string => {
        let out = '';
        let at = 0;
        for (const m of findPii(text, kinds)) {
          if (allow.has(m.value)) continue;
          out += text.slice(at, m.start) + tagFor(m.kind, m.value);
          at = m.end;
        }
        return out + text.slice(at);
      };

      const messages: LlmMessage[] = request.messages.map((m) =>
        // `replay` is provider data from an earlier answer: it already went through the provider, and it holds
        // placeholders, not values, because answers are restored only in `text`. It is passed on unchanged.
        m.role === 'assistant' ? { ...m, content: scrub(m.content) } : { role: 'user', content: scrub(m.content) },
      );
      return {
        request: { ...request, system: scrub(request.system), messages },
        counts,
        restore(text, json) {
          return text.replace(PLACEHOLDER, (whole) => {
            const value = byTag.get(whole);
            if (value === undefined) return whole;
            return json ? JSON.stringify(value).slice(1, -1) : value;
          });
        },
      };
    },
  };
}

/** The redaction key: derived from the gateway token, so it is stable across restarts without another setting. */
export function redactionKey(token: string): string {
  return createHmac('sha256', 'chainwright-redaction').update(token).digest('hex');
}
