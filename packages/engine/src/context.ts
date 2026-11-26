import { randomUUID } from 'node:crypto';
import { findTemplates, evaluate, parseExpression, type PathSegment } from '@chainwright/flow-schema';
import { EngineError } from './errors.js';

/**
 * Holds every value a step can read through ${...}:
 * env.*, secrets.*, data.*, flow context values, and values saved by earlier steps.
 */
export class RunContext {
  private readonly stepValues: Map<string, Record<string, unknown>>;
  /** Unique per run; adapters key per-run state (such as a browser session) by it. */
  readonly runId: string;

  constructor(
    readonly env: Record<string, unknown> = {},
    readonly secrets: Record<string, string> = {},
    readonly data: Record<string, unknown> = {},
    readonly vars: Record<string, unknown> = {},
    /** How to provide a missing secret; the CLI's default names the CW_SECRET_ variable. */
    private readonly missingSecretHint: (name: string) => string = (name) => `Set the CW_SECRET_${name.toUpperCase()} environment variable.`,
    /** Continue a run: its id and the values its finished steps saved (see RunState). */
    resume?: { runId: string; stepValues: Record<string, Record<string, unknown>> },
  ) {
    this.runId = resume?.runId ?? randomUUID();
    this.stepValues = new Map(Object.entries(resume?.stepValues ?? {}));
  }

  /** The values saved by finished steps, by step id, as plain data. */
  savedValues(): Record<string, Record<string, unknown>> {
    return Object.fromEntries(this.stepValues);
  }

  setStep(id: string, values: Record<string, unknown>): void {
    this.stepValues.set(id, values);
  }

  getStep(id: string): Record<string, unknown> | undefined {
    return this.stepValues.get(id);
  }

  resolve(segments: PathSegment[]): unknown {
    const [root, ...rest] = segments;
    const name = String(root);
    let base: unknown;
    if (name === 'env') base = this.env;
    else if (name === 'secrets') base = this.secrets;
    else if (name === 'data') base = this.data;
    else if (this.stepValues.has(name)) base = this.stepValues.get(name);
    else if (Object.hasOwn(this.vars, name)) base = this.vars[name];
    else throw new EngineError(`Unknown name "${name}"`);

    const first = rest[0];
    if (name === 'secrets' && typeof first === 'string' && !Object.hasOwn(this.secrets, first)) {
      throw new EngineError(`Secret "${first}" is not set. ${this.missingSecretHint(first)}`);
    }
    let cur: unknown = base;
    let walked = name;
    for (const seg of rest) {
      walked += typeof seg === 'number' ? `[${seg}]` : `.${seg}`;
      if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) {
        throw new EngineError(`"${walked}" has no value`);
      }
      cur = (cur as Record<string | number, unknown>)[seg];
    }
    if (cur === undefined) throw new EngineError(`"${walked}" has no value`);
    return cur;
  }

  /** Evaluates every ${...} in a string. A string that is exactly one ${...} keeps the value's type. */
  interpolateString(text: string): unknown {
    const parts = findTemplates(text);
    if (parts.length === 0) return text;
    const only = parts[0];
    if (parts.length === 1 && only && only.start === 0 && only.end === text.length) {
      return this.evaluateSource(only.source);
    }
    let out = '';
    let from = 0;
    for (const p of parts) {
      out += text.slice(from, p.start) + stringify(this.evaluateSource(p.source));
      from = p.end;
    }
    return out + text.slice(from);
  }

  /** Deeply replaces ${...} in strings inside objects and arrays. */
  interpolate<T>(value: T): T {
    if (typeof value === 'string') return this.interpolateString(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.interpolate(v)) as T;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.interpolate(v)])) as T;
    }
    return value;
  }

  private evaluateSource(source: string): unknown {
    return evaluate(parseExpression(source), (segments) => this.resolve(segments));
  }
}

function stringify(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
