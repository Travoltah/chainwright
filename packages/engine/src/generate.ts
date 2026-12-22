/**
 * Values for `${gen.*}` (ADR 0047). Each value comes from HMAC-SHA256 of the run's seed and its place: the flow, the
 * data row and where it is written. So retries get the same value, each row gets its own, and a rerun with the same
 * seed gets the same values again. Nothing here is random except a new seed.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { GeneratorArg } from '@chainwright/flow-schema';
import { EngineError } from './errors.js';

/** A new random seed: 16 hexadecimal characters. */
export function newSeed(): string {
  return randomBytes(8).toString('hex');
}

const SEED = /^[A-Za-z0-9_-]{1,64}$/;

/** A seed someone gave (`cw run --seed`, the API's `seed`): 1 to 64 letters, digits, `-` and `_`. */
export function isValidSeed(seed: string): boolean {
  return SEED.test(seed);
}

export const SEED_RULE = 'A seed is 1 to 64 letters, digits, "-" and "_", such as the seed shown in an earlier run\'s result';

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A stream of bytes for one place: HMAC blocks of the seed over the place and a block counter. */
class PlaceBytes {
  private buffer = Buffer.alloc(0);
  private block = 0;

  constructor(
    private readonly seed: string,
    private readonly place: string,
  ) {}

  take(n: number): Buffer {
    while (this.buffer.length < n) {
      const next = createHmac('sha256', this.seed).update(`${this.place}\n${this.block++}`).digest();
      this.buffer = Buffer.concat([this.buffer, next]);
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  /** A whole number from 0 to n - 1, without bias (n up to 2^48). */
  below(n: number): number {
    const space = 2 ** 48;
    const limit = space - (space % n);
    for (;;) {
      const v = this.take(6).readUIntBE(0, 6);
      if (v < limit) return v % n;
    }
  }
}

export interface GeneratorPlace {
  seed: string;
  flowId: string;
  /** The data row (1-based), or null for flows without a dataset. */
  row: number | null;
}

/** Makes generator values for one flow run (one data row) of a run. */
export class ValueGenerator {
  constructor(readonly at: GeneratorPlace) {}

  /** The value of `gen.<name>(args)` written at `place` (for example `step:pay/request.body.ref#0.0`). */
  value(name: string, args: GeneratorArg[], place: string): unknown {
    const bytes = new PlaceBytes(this.at.seed, `${this.at.flowId}\n${this.at.row ?? '-'}\n${place}`);
    const digits = (n: number): string => Array.from({ length: n }, () => String(bytes.below(10))).join('');
    const alnum = (n: number): string => Array.from({ length: n }, () => ALNUM.charAt(bytes.below(ALNUM.length))).join('');
    switch (name) {
      case 'uuid': {
        const b = Buffer.from(bytes.take(16));
        b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
        b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
        const h = b.toString('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
      }
      case 'digits':
        return digits(Number(args[0]));
      case 'int': {
        const min = Number(args[0]);
        const max = Number(args[1]);
        return min + bytes.below(max - min + 1);
      }
      case 'alnum':
        return alnum(Number(args[0]));
      case 'msisdn': {
        const prefix = typeof args[0] === 'string' ? args[0] : '2547';
        return prefix + digits(12 - prefix.length);
      }
      case 'email':
        return `cw-${alnum(10)}@${typeof args[0] === 'string' ? args[0] : 'example.test'}`;
      case 'pick':
        return args[bytes.below(args.length)];
      default:
        throw new EngineError(`"gen.${name}" is not a generator`);
    }
  }
}
