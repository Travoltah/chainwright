/**
 * Replaces secret values with •••• in anything shown to people: messages,
 * evidence, assertion details and reports. Values shorter than 3 characters
 * are not masked because they would hide ordinary text.
 */
export const MASK = '••••';

export class Masker {
  private readonly values: string[];

  constructor(secrets: Iterable<string>) {
    this.values = [...new Set([...secrets].filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
  }

  mask(text: string): string {
    let out = text;
    for (const v of this.values) out = out.split(v).join(MASK);
    return out;
  }

  maskDeep<T>(value: T): T {
    if (this.values.length === 0) return value;
    if (typeof value === 'string') return this.mask(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.maskDeep(v)) as T;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.maskDeep(v)])) as T;
    }
    return value;
  }
}
