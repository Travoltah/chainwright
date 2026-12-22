/**
 * The built-in generators of the expression language, `${gen.*}` (ADR 0047). This file only says which
 * generators exist and which arguments they take; the engine makes the values from the run's seed.
 */

export type GeneratorArg = number | string;

/** Generator names, in the order the reference lists them. */
export const GENERATOR_NAMES = ['uuid', 'digits', 'int', 'alnum', 'msisdn', 'email', 'pick'] as const;
export type GeneratorName = (typeof GENERATOR_NAMES)[number];

/** How each generator is written, for messages. */
export const GENERATOR_USAGE: Record<GeneratorName, string> = {
  uuid: 'gen.uuid',
  digits: 'gen.digits(n) with n from 1 to 32',
  int: 'gen.int(min, max) with whole numbers, min no larger than max',
  alnum: 'gen.alnum(n) with n from 1 to 64',
  msisdn: "gen.msisdn or gen.msisdn('2547'), with a prefix of 1 to 11 digits",
  email: "gen.email or gen.email('example.test')",
  pick: "gen.pick('a', 'b', ...) with at least one value",
};

/** The largest number `gen.int` accepts as min or max. */
export const MAX_GEN_INT = 1_000_000_000_000;

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;

export function isGeneratorName(name: string): name is GeneratorName {
  return (GENERATOR_NAMES as readonly string[]).includes(name);
}

const wholeIn = (v: GeneratorArg | undefined, min: number, max: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Checks a generator call. Returns a plain message when it is wrong, or undefined when it is fine. */
export function checkGenerator(name: string, args: GeneratorArg[]): string | undefined {
  if (!isGeneratorName(name)) {
    return `"gen.${name}" is not a generator. Use one of: ${GENERATOR_NAMES.map((n) => `gen.${n}`).join(', ')}`;
  }
  const usage = `Write ${GENERATOR_USAGE[name]}`;
  const [a, b] = args;
  switch (name) {
    case 'uuid':
      return args.length === 0 ? undefined : `gen.uuid takes no values. ${usage}`;
    case 'digits':
      return args.length === 1 && wholeIn(a, 1, 32) ? undefined : `Wrong values for gen.digits. ${usage}`;
    case 'alnum':
      return args.length === 1 && wholeIn(a, 1, 64) ? undefined : `Wrong values for gen.alnum. ${usage}`;
    case 'int':
      return args.length === 2 && wholeIn(a, -MAX_GEN_INT, MAX_GEN_INT) && wholeIn(b, -MAX_GEN_INT, MAX_GEN_INT) && (a as number) <= (b as number)
        ? undefined
        : `Wrong values for gen.int. ${usage}, each between -${MAX_GEN_INT} and ${MAX_GEN_INT}`;
    case 'msisdn':
      return args.length === 0 || (args.length === 1 && typeof a === 'string' && /^\d{1,11}$/.test(a)) ? undefined : `Wrong values for gen.msisdn. ${usage}`;
    case 'email':
      return args.length === 0 || (args.length === 1 && typeof a === 'string' && DOMAIN.test(a)) ? undefined : `Wrong values for gen.email. ${usage}, with a domain name`;
    case 'pick':
      return args.length >= 1 ? undefined : `gen.pick needs at least one value. ${usage}`;
  }
}
