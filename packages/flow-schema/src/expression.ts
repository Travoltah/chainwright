/**
 * The ${...} expression language used inside flow files.
 *
 * Supported: numbers, quoted strings, paths (`dial.txnRef`, `rows[0].balance`),
 * parentheses, unary minus and + - * /. `+` concatenates when either side is a
 * non-numeric string. There are no function calls and nothing is ever passed
 * to eval, so flow files cannot run arbitrary code.
 */

export type PathSegment = string | number;

export type Expr =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'path'; segments: PathSegment[] }
  | { type: 'bin'; op: '+' | '-' | '*' | '/'; left: Expr; right: Expr }
  | { type: 'neg'; arg: Expr };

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
    } else if ('+-*/().[]'.includes(c)) {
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

/** Evaluates an expression. `resolve` looks up a path and throws if it has no value. */
export function evaluate(e: Expr, resolve: (segments: PathSegment[]) => unknown): unknown {
  switch (e.type) {
    case 'num':
    case 'str':
      return e.value;
    case 'path':
      return resolve(e.segments);
    case 'neg':
      return -requireNumber(evaluate(e.arg, resolve));
    case 'bin': {
      const l = evaluate(e.left, resolve);
      const r = evaluate(e.right, resolve);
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
