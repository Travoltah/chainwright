import { randomUUID } from 'node:crypto';
import { findTemplates, evaluate, parseExpression, secretRef, type PathSegment } from '@chainwright/flow-schema';
import { EngineError } from './errors.js';
import type { ValueGenerator } from './generate.js';

/**
 * Holds every value a step can read through ${...}:
 * env.*, secrets.*, data.*, flow context values, values saved by earlier steps, and generated values (gen.*).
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
    /** Makes `${gen.*}` values from the run's seed (ADR 0047); without it, generators are refused. */
    private readonly generator?: ValueGenerator,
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
    else if (name === 'data') base = this.dataWithSecrets(rest[0]);
    else if (this.stepValues.has(name)) base = this.stepValues.get(name);
    // A context value that generates (`msisdn: "${gen.msisdn}"`) is worked out from its place, so it is the same
    // every time it is read in this run and row.
    else if (Object.hasOwn(this.vars, name)) base = this.interpolate(this.vars[name], `context.${name}`);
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

  /**
   * The data row, with a `secret:<name>` cell (ADR 0047) replaced by the secret's value when it is read. Only the
   * column being read is resolved, so a row's other secrets need not be set.
   */
  private dataWithSecrets(column: PathSegment | undefined): Record<string, unknown> {
    if (typeof column !== 'string' || !Object.hasOwn(this.data, column)) return this.data;
    const ref = secretRef(this.data[column]);
    if (ref === undefined) return this.data;
    if (typeof ref !== 'string') throw new EngineError(`data.${column} refers to "secret:${ref.invalid}", which is not a valid secret name`);
    if (!Object.hasOwn(this.secrets, ref)) {
      throw new EngineError(`data.${column} refers to the secret "${ref}", which is not set. ${this.missingSecretHint(ref)}`);
    }
    return { ...this.data, [column]: this.secrets[ref] };
  }

  /**
   * Evaluates every ${...} in a string. A string that is exactly one ${...} keeps the value's type. `place` names
   * where the text is written (for example `step:pay/request.url`), which generated values depend on.
   */
  interpolateString(text: string, place = ''): unknown {
    const parts = findTemplates(text);
    if (parts.length === 0) return text;
    const only = parts[0];
    if (parts.length === 1 && only && only.start === 0 && only.end === text.length) {
      return this.evaluateSource(only.source, `${place}#0`);
    }
    let out = '';
    let from = 0;
    parts.forEach((p, i) => {
      out += text.slice(from, p.start) + stringify(this.evaluateSource(p.source, `${place}#${i}`));
      from = p.end;
    });
    return out + text.slice(from);
  }

  /** Deeply replaces ${...} in strings inside objects and arrays. `place` names where `value` is written. */
  interpolate<T>(value: T, place = ''): T {
    if (typeof value === 'string') return this.interpolateString(value, place) as T;
    if (Array.isArray(value)) return value.map((v, i) => this.interpolate(v, `${place}[${i}]`)) as T;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.interpolate(v, place ? `${place}.${k}` : k)])) as T;
    }
    return value;
  }

  private evaluateSource(source: string, place: string): unknown {
    return evaluate(
      parseExpression(source),
      (segments) => this.resolve(segments),
      (gen, index) => {
        if (!this.generator) throw new EngineError(`gen.${gen.name} cannot be used here`);
        return this.generator.value(gen.name, gen.args, `${place}.${index}`);
      },
    );
  }
}

function stringify(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
