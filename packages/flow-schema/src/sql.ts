/**
 * Named SQL parameters (`:name`) used by database steps.
 *
 * Placeholders are found by a small scanner that skips quoted text ('...', "...", `...`),
 * dollar-quoted text ($$...$$, $tag$...$tag$), comments (-- and /* *\/) and `::` casts,
 * so `WHERE note = ':not_a_param'` and `amount::numeric` are left alone.
 * Values are always sent to the database as parameters, never pasted into the SQL.
 */

export interface CompiledSql {
  /**
   * SQL with positional placeholders: `$1, $2, ...` (Postgres), `@p1, @p2, ...` (SQL Server) or `:p1, :p2, ...`
   * (Oracle), where a name used twice reuses its number, or `?` (MySQL; one per use).
   */
  text: string;
  /** names[i] is the parameter for the (i + 1)th placeholder: `$(i + 1)`, `@p(i + 1)`, or the (i + 1)th `?`. */
  names: string[];
}

/**
 * How placeholders are written: `numbered` for Postgres (`$1`), `question` for MySQL (`?`), `at` for SQL Server
 * (`@p1`), `colon` for Oracle (`:p1`).
 */
export type PlaceholderStyle = 'numbered' | 'question' | 'at' | 'colon';

const PREFIX: Record<Exclude<PlaceholderStyle, 'question'>, string> = { numbered: '$', at: '@p', colon: ':p' };

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

export function compileNamedParams(sql: string, style: PlaceholderStyle = 'numbered'): CompiledSql {
  const names: string[] = [];
  let out = '';
  let i = 0;

  const copyUntil = (end: string, from: number): number => {
    const close = sql.indexOf(end, from);
    const stop = close < 0 ? sql.length : close + end.length;
    out += sql.slice(i, stop);
    return stop;
  };

  while (i < sql.length) {
    const c = sql.charAt(i);
    const next = sql.charAt(i + 1);

    if (c === "'" || c === '"' || c === '`') {
      // Quoted text or identifier; a doubled quote ('') is an escaped quote and stays inside.
      let j = i + 1;
      for (;;) {
        const k = sql.indexOf(c, j);
        if (k < 0) {
          j = sql.length;
          break;
        }
        if (sql.charAt(k + 1) === c) {
          j = k + 2;
          continue;
        }
        j = k + 1;
        break;
      }
      out += sql.slice(i, j);
      i = j;
    } else if (c === '[' && style === 'at') {
      // A SQL Server name in brackets, such as [odd:column].
      i = copyUntil(']', i + 1);
    } else if (c === '-' && next === '-') {
      i = copyUntil('\n', i);
    } else if (c === '/' && next === '*') {
      i = copyUntil('*/', i + 2);
    } else if (c === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) i = copyUntil(tag[0], i + tag[0].length);
      else {
        out += c;
        i++;
      }
    } else if (c === ':' && next === ':') {
      out += '::';
      i += 2;
    } else if (c === ':' && IDENT_START.test(next)) {
      let j = i + 1;
      while (j < sql.length && IDENT_PART.test(sql.charAt(j))) j++;
      const name = sql.slice(i + 1, j);
      if (style === 'question') {
        names.push(name);
        out += '?';
      } else {
        let index = names.indexOf(name);
        if (index < 0) {
          names.push(name);
          index = names.length - 1;
        }
        out += `${PREFIX[style]}${index + 1}`;
      }
      i = j;
    } else {
      out += c;
      i++;
    }
  }
  return { text: out, names };
}

/** The distinct :name parameters a query uses, in order of first use. */
export function findNamedParams(sql: string): string[] {
  return [...new Set(compileNamedParams(sql).names)];
}

const READ = /^(select|with)\b/i;

/** The statement with leading comments and whitespace removed, to see what kind it is. */
export function statementStart(text: string): string {
  let s = text;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, '').replace(/^--[^\n]*(\n|$)/, '').replace(/^\/\*[\s\S]*?\*\//, '');
    if (s === before) return s;
  }
}

/**
 * True for a statement a read-only connection runs: SELECT, or WITH ... SELECT. Used by drivers whose read-only
 * transactions do not stop every write (SQL Server has none; Oracle commits DDL on its own).
 */
export function isReadStatement(text: string): boolean {
  return READ.test(statementStart(text).replace(/^\(+\s*/, ''));
}
