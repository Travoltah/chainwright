/**
 * Semantic checks that the schema alone cannot express:
 *  - step ids are unique across setup, steps and teardown
 *  - every step has either a plain-English intent or the channel details
 *  - every ${...} reference points at env, secrets, data, a context value or an earlier step
 *  - generators (${gen.*}) are written correctly, and used only in context and steps (ADR 0047)
 *  - secrets are not written in plain text
 */
import { collectGenerators, collectPaths, ExpressionError, findTemplates, parseExpression, type PathSegment } from './expression.js';
import { CHANNEL_LABELS, COMPILED_FIELDS, isCompiled, isDataQuery, type Flow, type Phase, type Step } from './schema.js';
import { findNamedParams, isReadStatement } from './sql.js';
import { parseMobileAction } from './mobile.js';
import { FIGMA_TOKEN_REFERENCE, parseWebAction, WebActionError } from './web.js';
import { describeMissingDataKey, findMissingDataKeys, referencedDataKeys } from './dataset.js';
import { findDataSecretProblems } from './secret-names.js';

export type IssueLevel = 'error' | 'warning';

export interface Issue {
  level: IssueLevel;
  /** Readable location such as "steps[2].request.url". Empty for file-level problems. */
  path: string;
  message: string;
  /** 1-based line number in the source file, when known. */
  line?: number;
  /** Location as segments, used to find the line number. */
  at?: PathSegment[];
}

const RESERVED_ROOTS = new Set(['env', 'secrets', 'data']);
const SENSITIVE_KEY = /(password|passwd|^pin$|secret|token|api[_-]?key|authorization)/i;

export function formatPath(segments: readonly PathSegment[]): string {
  let s = '';
  for (const seg of segments) s += typeof seg === 'number' ? `[${seg}]` : s ? `.${seg}` : seg;
  return s;
}

function issue(level: IssueLevel, at: PathSegment[], message: string): Issue {
  return { level, path: formatPath(at), message, at };
}

interface FoundTemplate {
  at: PathSegment[];
  text: string;
}

/** Collects strings that contain ${...}, skipping `extract` (its values are patterns, not templates). */
function collectTemplateStrings(value: unknown, at: PathSegment[], out: FoundTemplate[], skipExtract: boolean): void {
  if (typeof value === 'string') {
    if (value.includes('${')) out.push({ at, text: value });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => collectTemplateStrings(v, [...at, i], out, false));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (skipExtract && k === 'extract') continue;
      collectTemplateStrings(v, [...at, k], out, false);
    }
  }
}

function findPlainSecrets(value: unknown, at: PathSegment[], out: Issue[]): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findPlainSecrets(v, [...at, i], out));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'extract' || k === 'assert') continue;
      if (SENSITIVE_KEY.test(k) && typeof v === 'string' && v.length > 0 && !v.includes('${')) {
        out.push(
          issue('warning', [...at, k], `"${k}" looks like a secret written in plain text. Use \${secrets.name} instead.`),
        );
      } else {
        findPlainSecrets(v, [...at, k], out);
      }
    }
  }
}

/** True when the flow writes any generator (`${gen.*}`) in its context or steps (ADR 0047). */
export function flowUsesGenerators(flow: Flow): boolean {
  const found: FoundTemplate[] = [];
  collectTemplateStrings(flow.context, ['context'], found, false);
  for (const phase of ['setup', 'steps', 'teardown'] as const) flow[phase].forEach((step, i) => collectTemplateStrings(step, [phase, i], found, true));
  return found.some(({ text }) => {
    try {
      return findTemplates(text).some((t) => collectGenerators(parseExpression(t.source)).length > 0);
    } catch {
      return false;
    }
  });
}

export function validateFlow(flow: Flow): Issue[] {
  const issues: Issue[] = [];
  const phases: [Phase, Step[]][] = [
    ['setup', flow.setup],
    ['steps', flow.steps],
    ['teardown', flow.teardown],
  ];

  // Pass 1: unique ids and runnable content.
  const firstSeen = new Map<string, string>();
  for (const [phase, steps] of phases) {
    steps.forEach((step, i) => {
      const at: PathSegment[] = [phase, i];
      const where = formatPath(at);
      const earlier = firstSeen.get(step.id);
      if (earlier !== undefined) {
        issues.push(issue('error', [...at, 'id'], `Step id "${step.id}" is already used at ${earlier}`));
      } else {
        firstSeen.set(step.id, where);
      }
      if (step.channel === 'web') {
        (step.actions ?? []).forEach((action, j) => {
          try {
            const parsed = parseWebAction(action);
            // A Figma token is a secret: the flow names it and never holds it (ADR 0059).
            if (parsed.type === 'expectScreenshot' && parsed.figma && !FIGMA_TOKEN_REFERENCE.test(parsed.figma.token.trim())) {
              issues.push(
                issue(
                  'error',
                  [...at, 'actions', j, 'expect', 'figma', 'token'],
                  `Action ${j + 1}: "token" must name a secret, such as "\${secrets.figma_token}"; never write the Figma token itself in the flow`,
                ),
              );
            }
            // A literal value typed into a password or PIN field is a secret in plain text.
            if (parsed.type === 'fill' && !parsed.value.includes('${') && typeof parsed.target === 'object') {
              const described = [parsed.target.label, parsed.target.placeholder, parsed.target.name, parsed.target.testId].join(' ');
              if (/password|passcode|\bpin\b|secret|token/i.test(described)) {
                issues.push(
                  issue('warning', [...at, 'actions', j, 'fill', 'value'], `Action ${j + 1} types a password or PIN in plain text. Use \${secrets.name} instead.`),
                );
              }
            }
          } catch (e) {
            if (!(e instanceof WebActionError)) throw e;
            issues.push(issue('error', [...at, 'actions', j, ...e.at], `Action ${j + 1}: ${e.message}`));
          }
        });
      }
      if (step.channel === 'mobile') {
        (step.actions ?? []).forEach((action, j) => {
          try {
            const parsed = parseMobileAction(action);
            if (parsed.type === 'fill' && !parsed.value.includes('${')) {
              const described = [parsed.target.label, parsed.target.placeholder, parsed.target.name, parsed.target.testId].join(' ');
              if (/password|passcode|\bpin\b|secret|token/i.test(described)) {
                issues.push(
                  issue('warning', [...at, 'actions', j, 'fill', 'value'], `Action ${j + 1} types a password or PIN in plain text. Use \${secrets.name} instead.`),
                );
              }
            }
          } catch (e) {
            if (!(e instanceof WebActionError)) throw e;
            issues.push(issue('error', [...at, 'actions', j, ...e.at], `Action ${j + 1}: ${e.message}`));
          }
        });
      }
      if (step.channel === 'ussd') {
        (step.inputs ?? []).forEach((reply, j) => {
          // The callback protocol joins replies with "*", so a literal "*" reads as two replies (ADR 0044).
          if (reply.replace(/\$\{[^}]*\}/g, '').includes('*')) {
            issues.push(
              issue('warning', [...at, 'inputs', j], `Reply ${j + 1} contains "*". USSD gateways join replies with "*", so the application will read it as more than one reply.`),
            );
          }
        });
      }
      if (step.channel === 'perf' && step.request && 'from' in step.request) {
        const from = step.request.from;
        const source = phases.flatMap(([, s]) => s).find((s) => s.id === from);
        if (!source) issues.push(issue('error', [...at, 'request', 'from'], `There is no step "${from}" to copy the request from`));
        else if (source.channel !== 'api' || !source.request) {
          issues.push(issue('error', [...at, 'request', 'from'], `"${from}" is not an API step with a request; a load test copies the request of an API step`));
        }
      }
      if (step.channel === 'db' && step.query) {
        const params = step.params ?? {};
        for (const name of findNamedParams(step.query)) {
          if (!Object.hasOwn(params, name)) {
            issues.push(issue('error', [...at, 'query'], `The query uses :${name} but params has no "${name}"`));
          }
        }
      }
      if (!step.intent && !isCompiled(step)) {
        issues.push(
          issue(
            'error',
            at,
            `Step "${step.id}" needs an intent in plain English or ${COMPILED_FIELDS[step.channel]} for the ${CHANNEL_LABELS[step.channel]} channel`,
          ),
        );
      }
    });
  }

  // Context values may generate values (`msisdn: "${gen.msisdn}"`), but read nothing else: they are worked out
  // before any step, once per run and data row (ADR 0047).
  const generatedContext = new Set<string>();
  for (const [name, value] of Object.entries(flow.context)) {
    if (name === 'gen') {
      issues.push(issue('error', ['context', name], 'The name "gen" is kept for generators (${gen.uuid} and others). Choose another context name'));
    }
    const found: FoundTemplate[] = [];
    collectTemplateStrings(value, ['context', name], found, false);
    for (const { at, text } of found) {
      try {
        for (const t of findTemplates(text)) {
          const expr = parseExpression(t.source);
          if (collectGenerators(expr).length > 0) generatedContext.add(name);
          if (collectPaths(expr).length > 0) {
            issues.push(issue('error', at, `Context values can generate values (\${gen.*}) but cannot read other values, so \${${t.source}} cannot be used here. Read it in the steps instead`));
          }
        }
      } catch (e) {
        if (!(e instanceof ExpressionError)) throw e;
        issues.push(issue('error', at, e.message));
      }
    }
  }

  // Pass 2: references, in run order.
  const defined = new Map<string, Step>();
  for (const [phase, steps] of phases) {
    steps.forEach((step, i) => {
      const found: FoundTemplate[] = [];
      collectTemplateStrings(step, [phase, i], found, true);
      for (const { at, text } of found) {
        let sources: string[];
        try {
          sources = findTemplates(text).map((t) => t.source);
        } catch (e) {
          issues.push(issue('error', at, (e as Error).message));
          continue;
        }
        for (const source of sources) {
          let paths: PathSegment[][];
          try {
            paths = collectPaths(parseExpression(source));
          } catch (e) {
            if (e instanceof ExpressionError) {
              issues.push(issue('error', at, e.message));
              continue;
            }
            throw e;
          }
          for (const segments of paths) {
            const root = String(segments[0]);
            if (RESERVED_ROOTS.has(root) || Object.hasOwn(flow.context, root)) continue;
            if (root === step.id) {
              issues.push(issue('error', at, `Step "${step.id}" cannot use its own values in \${${source}}`));
              continue;
            }
            const target = defined.get(root);
            if (target) {
              const field = segments[1];
              if (target.extract && typeof field === 'string' && !Object.hasOwn(target.extract, field)) {
                issues.push(
                  issue(
                    'warning',
                    at,
                    `Step "${root}" does not extract "${field}". \${${source}} only works if the ${CHANNEL_LABELS[target.channel]} channel returns it`,
                  ),
                );
              }
            } else if (firstSeen.has(root)) {
              issues.push(
                issue('error', at, `Step "${root}" runs after this step, so \${${source}} has no value yet`),
              );
            } else {
              issues.push(
                issue(
                  'error',
                  at,
                  `Unknown name "${root}" in \${${source}}. Use env., secrets., data., a context value or an earlier step id`,
                ),
              );
            }
          }
        }
      }
      defined.set(step.id, step);
      findPlainSecrets(step, [phase, i], issues);
    });
  }

  // Inline datasets: every row should have every column the steps read, and no secret values (ADR 0047).
  if (Array.isArray(flow.data)) {
    for (const m of findMissingDataKeys(flow.data, referencedDataKeys(flow))) {
      issues.push(issue('warning', ['data', m.row - 1], describeMissingDataKey(m)));
    }
    for (const p of findDataSecretProblems(flow.data, 'data')) issues.push(issue('error', ['data', p.row, p.column], p.message));
  }
  // Datasets from a query: read-only, every :name has a value, and values come from env, secrets or context only
  // (the query runs before any row or step).
  if (isDataQuery(flow.data)) {
    const source = flow.data;
    if (!isReadStatement(source.query)) {
      issues.push(issue('error', ['data', 'query'], 'A data query reads rows: start it with SELECT (or WITH ... SELECT)'));
    }
    const params = source.params ?? {};
    for (const name of findNamedParams(source.query)) {
      if (!Object.hasOwn(params, name)) issues.push(issue('error', ['data', 'query'], `The data query uses :${name} but params has no "${name}"`));
    }
    const found: FoundTemplate[] = [];
    collectTemplateStrings(source, ['data'], found, false);
    for (const { at, text } of found) {
      try {
        for (const t of findTemplates(text)) {
          const expr = parseExpression(t.source);
          if (collectGenerators(expr).length > 0) {
            issues.push(issue('error', at, `The data query runs once before any row, so it cannot generate values (\${${t.source}}). Use env., secrets. or a context value without gen.`));
          }
          for (const segments of collectPaths(expr)) {
            const root = String(segments[0]);
            if (generatedContext.has(root)) {
              issues.push(issue('error', at, `The data query runs once before any row, but context value "${root}" is generated for each row. Use env., secrets. or a context value without gen.`));
              continue;
            }
            if (root === 'env' || root === 'secrets' || Object.hasOwn(flow.context, root)) continue;
            issues.push(
              issue('error', at, `The data query runs before any step or row, so \${${t.source}} cannot be used there. Use env., secrets. or a context value`),
            );
          }
        }
      } catch (e) {
        if (!(e instanceof ExpressionError)) throw e;
        issues.push(issue('error', at, e.message));
      }
    }
    findPlainSecrets(source, ['data'], issues);
  }
  if (flow.parallelRows !== undefined && flow.data === undefined) {
    issues.push(issue('warning', ['parallelRows'], 'parallelRows has no effect without data: rows; add a data: section or remove it'));
  }

  return issues;
}
