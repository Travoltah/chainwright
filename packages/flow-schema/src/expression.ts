/**
 * The ${...} expression language used inside flow files.
 *
 * Supported: numbers, quoted strings, paths (`dial.txnRef`, `rows[0].balance`),
 * parentheses, unary minus and + - * /. `+` concatenates when either side is a
 * non-numeric string. The only calls are the built-in generators (`gen.digits(6)`,
 * ADR 0047), with literal arguments; nothing is ever passed to eval, so flow files
 * cannot run arbitrary code.
 */
import { checkGenerator, type GeneratorArg } from './generators.js';

export type PathSegment = string | number;

export type Expr =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'path'; segments: PathSegment[] }
  | { type: 'bin'; op: '+' | '-' | '*' | '/'; left: Expr; right: Expr }
  | { type: 'neg'; arg: Expr }
  | { type: 'gen'; name: string; args: GeneratorArg[] };

export class ExpressionError extends Error {
  override name = 'ExpressionError';
}

export interface TemplatePart {
  /** Index of `$` in the text. */
  start: number;
  /** Index just after the closing `}`. */
  end: number;
  /** Expression text between `${` and `}`, trimmed. */
  source: string;
}

/** Finds every `${...}` in a string. */
export function findTemplates(text: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf('${', from);
    if (start < 0) break;
    const close = text.indexOf('}', start + 2);
    if (close < 0) throw new ExpressionError('Missing "}" after "${" in: ' + text);
    const source = text.slice(start + 2, close).trim();
    if (!source) throw new ExpressionError('Empty "${}" in: ' + text);
    parts.push({ start, end: close + 1, source });
    from = close + 1;
  }
  return parts;
}

type Token =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src.charAt(i);
    if (/\s/.test(c)) {
      i++;
    } else if (/[0-9]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src.charAt(j))) j++;
      const v = Number(src.slice(i, j));
      if (Number.isNaN(v)) throw new ExpressionError(`"${src.slice(i, j)}" is not a number in: ${src}`);
      out.push({ t: 'num', v });
      i = j;
    } else if (c === '"' || c === "'") {
      const j = src.indexOf(c, i + 1);
      if (j < 0) throw new ExpressionError(`Unclosed text in: ${src}`);
      out.push({ t: 'str', v: src.slice(i + 1, j) });
      i = j + 1;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src.charAt(j))) j++;
      out.push({ t: 'id', v: src.slice(i, j) });
      i = j;
    } else if ('+-*/().[],'.includes(c)) {
      out.push({ t: 'op', v: c });
      i++;
    } else {
      throw new ExpressionError(`Unexpected "${c}" in: ${src}`);
    }
  }
  return out;
}

/** Parses the text inside `${...}` into an expression tree. */
export function parseExpression(src: string): Expr {
  const toks = tokenize(src);
  let p = 0;
  const isOp = (v: string): boolean => {
    const t = toks[p];
    return t !== undefined && t.t === 'op' && t.v === v;
  };
  const fail = (what: string): never => {
    throw new ExpressionError(`${what} in: ${src}`);
  };
  const isOpAt = (at: number, v: string): boolean => {
    const t = toks[at];
    return t !== undefined && t.t === 'op' && t.v === v;
  };

  /** `gen.name` or `gen.name(literal, ...)`: a built-in generator (ADR 0047). */
  function generator(): Expr {
    p += 2;
    const n = toks[p];
    if (n === undefined || n.t !== 'id') return fail('Expected a generator name after "gen."');
    p++;
    const args: GeneratorArg[] = [];
    if (isOp('(')) {
      p++;
      while (!isOp(')')) {
        const negative = isOp('-');
        if (negative) p++;
        const a = toks[p];
        if (a !== undefined && a.t === 'num') args.push(negative ? -a.v : a.v);
        else if (a !== undefined && a.t === 'str' && !negative) args.push(a.v);
        else fail(`gen.${n.v} takes literal numbers or quoted text, not names or expressions`);
        p++;
        if (isOp(',')) p++;
        else if (!isOp(')')) fail(`Missing ")" after the values of gen.${n.v}`);
      }
      p++;
    }
    if (isOp('.') || isOp('[')) fail(`gen.${n.v} gives a single value; it has no fields`);
    const problem = checkGenerator(n.v, args);
    if (problem) fail(problem);
    return { type: 'gen', name: n.v, args };
  }

  function expr(): Expr {
    let left = term();
    while (isOp('+') || isOp('-')) {
      const op = (toks[p++] as { v: '+' | '-' }).v;
      left = { type: 'bin', op, left, right: term() };
    }
    return left;
  }
  function term(): Expr {
    let left = factor();
    while (isOp('*') || isOp('/')) {
      const op = (toks[p++] as { v: '*' | '/' }).v;
      left = { type: 'bin', op, left, right: factor() };
    }
    return left;
  }
  function factor(): Expr {
    const t = toks[p];
    if (t === undefined) return fail('Expression ends too early');
    if (t.t === 'num') {
      p++;
      return { type: 'num', value: t.v };
    }
    if (t.t === 'str') {
      p++;
      return { type: 'str', value: t.v };
    }
    if (isOp('-')) {
      p++;
      return { type: 'neg', arg: factor() };
    }
    if (isOp('(')) {
      p++;
      const e = expr();
      if (!isOp(')')) fail('Missing ")"');
      p++;
      return e;
    }
    if (t.t === 'id' && t.v === 'gen' && isOpAt(p + 1, '.')) return generator();
    if (t.t === 'id') {
      p++;
      const segments: PathSegment[] = [t.v];
      for (;;) {
        if (isOp('.')) {
          p++;
          const n = toks[p];
          if (n === undefined || n.t !== 'id') fail('Expected a name after "."');
          segments.push((n as { v: string }).v);
          p++;
        } else if (isOp('[')) {
          p++;
          const n = toks[p];
          if (n === undefined || n.t !== 'num' || !Number.isInteger(n.v)) fail('Expected a whole number inside "[ ]"');
          segments.push((n as { v: number }).v);
          p++;
          if (!isOp(']')) fail('Missing "]"');
          p++;
        } else {
          break;
        }
      }
      return { type: 'path', segments };
    }
    return fail(`Unexpected "${String(t.v)}"`);
  }

  const result = expr();
  const rest = toks[p];
  if (rest !== undefined) fail(`Unexpected "${String(rest.v)}"`);
  return result;
}

/** Lists every path the expression reads, such as ["dial", "txnRef"]. */
export function collectPaths(e: Expr, out: PathSegment[][] = []): PathSegment[][] {
  switch (e.type) {
    case 'path':
      out.push(e.segments);
      break;
    case 'bin':
      collectPaths(e.left, out);
      collectPaths(e.right, out);
      break;
    case 'neg':
      collectPaths(e.arg, out);
      break;
    default:
      break;
  }
  return out;
}

/** Lists every generator the expression calls, in evaluation order. */
export function collectGenerators(e: Expr, out: Extract<Expr, { type: 'gen' }>[] = []): Extract<Expr, { type: 'gen' }>[] {
  if (e.type === 'gen') out.push(e);
  else if (e.type === 'bin') {
    collectGenerators(e.left, out);
    collectGenerators(e.right, out);
  } else if (e.type === 'neg') collectGenerators(e.arg, out);
  return out;
}

/**
 * Makes a generator's value. `index` counts the generators of one expression in evaluation order (0, 1, ...), so
 * `${gen.digits(2) + gen.digits(2)}` gives two values.
 */
export type GenerateValue = (gen: Extract<Expr, { type: 'gen' }>, index: number) => unknown;

const PLAIN_NUMBER = /^\s*-?\d+(\.\d+)?\s*$/;
const GROUPED_NUMBER = /^\s*-?\d{1,3}(,\d{3})+(\.\d+)?\s*$/;

/** Returns the value as a number when it is a number or a numeric string ("12,450.00" included), else undefined. */
export function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    if (PLAIN_NUMBER.test(v)) return Number(v);
    if (GROUPED_NUMBER.test(v)) return Number(v.replace(/,/g, ''));
  }
  return undefined;
}

function requireNumber(v: unknown): number {
  const n = asNumber(v);
  if (n === undefined) throw new ExpressionError(`${JSON.stringify(v)} is not a number`);
  return n;
}

/**
 * Evaluates an expression. `resolve` looks up a path and throws if it has no value; `generate` makes generator
 * values (without it, generators are refused).
 */
export function evaluate(e: Expr, resolve: (segments: PathSegment[]) => unknown, generate?: GenerateValue): unknown {
  let count = 0;
  const gen: GenerateValue = (g) => {
    if (!generate) throw new ExpressionError(`gen.${g.name} cannot be used here`);
    return generate(g, count++);
  };
  return evaluateNode(e, resolve, gen);
}

function evaluateNode(e: Expr, resolve: (segments: PathSegment[]) => unknown, gen: GenerateValue): unknown {
  switch (e.type) {
    case 'num':
    case 'str':
      return e.value;
    case 'path':
      return resolve(e.segments);
    case 'gen':
      return gen(e, 0);
    case 'neg':
      return -requireNumber(evaluateNode(e.arg, resolve, gen));
    case 'bin': {
      const l = evaluateNode(e.left, resolve, gen);
      const r = evaluateNode(e.right, resolve, gen);
      if (e.op === '+' && (asNumber(l) === undefined || asNumber(r) === undefined)) {
        return String(l) + String(r);
      }
      const a = requireNumber(l);
      const b = requireNumber(r);
      switch (e.op) {
        case '+':
          return roundFloat(a + b);
        case '-':
          return roundFloat(a - b);
        case '*':
          return roundFloat(a * b);
        case '/':
          if (b === 0) throw new ExpressionError('Division by zero');
          return roundFloat(a / b);
      }
    }
  }
}

/** Removes binary floating-point noise such as 0.1 + 0.2 = 0.30000000000000004. */
function roundFloat(n: number): number {
  return Math.round(n * 1e9) / 1e9;
}
