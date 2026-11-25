/** Helpers shared by the cw commands: I/O, colours, files, environment files, datasets, step lines. */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ClaudeCompilerOptions, StepCompiler } from '@chainwright/author';
import {
  CHANNEL_LABELS,
  DatasetError,
  parseDatasetText,
  splitDataRef,
  type DataRow,
  type Issue,
} from '@chainwright/flow-schema';
import {
  parseDatabases,
  parseWebConfig,
  type DatabaseConfig,
  type RunStatus,
  type StepResult,
  type StepStatus,
  type WebConfig,
} from '@chainwright/engine';

export const VERSION = '0.1.0';

export const EXIT = { ok: 0, failed: 1, usage: 2, incomplete: 3 } as const;

export interface Io {
  out(line: string): void;
  err(line: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  color: boolean;
  /** Creates the AI Author's model client. Tests inject a scripted one; the default is Claude. */
  makeCompiler?: (options: ClaudeCompilerOptions) => StepCompiler;
}

/** A mistake in how cw was called; reported without a stack trace, exit code 2. */
export class UsageError extends Error {}

export function paint(io: Io, code: number, text: string): string {
  return io.color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

export function colourOf(status: RunStatus): number {
  return status === 'passed' ? 32 : status === 'failed' ? 31 : 33;
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export function exitFor(status: RunStatus): number {
  return status === 'passed' ? EXIT.ok : status === 'incomplete' ? EXIT.incomplete : EXIT.failed;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

/** Expands files and folders into *.flow.yaml / *.flow.yml files, sorted. */
export async function findFlowFiles(paths: string[], cwd: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(full);
      } else if (/\.flow\.ya?ml$/i.test(entry.name)) {
        found.push(full);
      }
    }
  };
  for (const p of paths) {
    const abs = resolve(cwd, p);
    const info = await stat(abs).catch(() => undefined);
    if (!info) throw new UsageError(`Path not found: ${p}`);
    if (info.isDirectory()) await walk(abs);
    else found.push(abs);
  }
  return [...new Set(found)].sort();
}

export async function isFile(path: string, cwd: string): Promise<boolean> {
  const info = await stat(resolve(cwd, path)).catch(() => undefined);
  return info?.isFile() ?? false;
}

export function describeIssue(rel: string, i: Issue, io: Io): string {
  const level = i.level === 'error' ? paint(io, 31, 'error  ') : paint(io, 33, 'warning');
  const where = i.path ? `${i.path}: ` : '';
  return `    ${rel}:${i.line ?? 1}  ${level}  ${where}${i.message}`;
}

/** CW_SECRET_PIN=1234 becomes { pin: "1234" }. */
export function secretsFromEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('CW_SECRET_') && v !== undefined && k.length > 'CW_SECRET_'.length) {
      out[k.slice('CW_SECRET_'.length).toLowerCase()] = v;
    }
  }
  return out;
}

export interface EnvFile {
  env: Record<string, unknown>;
  data: Record<string, unknown>;
  databases: Record<string, DatabaseConfig>;
  web: WebConfig;
}

export function emptyEnvFile(): EnvFile {
  return { env: {}, data: {}, databases: {}, web: parseWebConfig({}) };
}

const ENV_FILE_KEYS = new Set(['env', 'data', 'databases', 'web']);
const SECTIONS = 'env:, data:, databases: or web:';

/** Reads an environment file: env:, data: and databases: sections. */
export async function loadEnvFile(file: string, cwd: string): Promise<EnvFile> {
  const text = await readFile(resolve(cwd, file), 'utf8').catch(() => {
    throw new UsageError(`Environment file not found: ${file}`);
  });
  let loaded: unknown;
  try {
    loaded = parseYaml(text) ?? {};
  } catch (e) {
    throw new UsageError(`${file} is not valid YAML or JSON: ${(e as Error).message.split('\n')[0]}`);
  }
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
    throw new UsageError(`${file} must contain ${SECTIONS} sections`);
  }
  const unknown = Object.keys(loaded).filter((k) => !ENV_FILE_KEYS.has(k));
  if (unknown.length) {
    throw new UsageError(`${file}: unknown section ${unknown.map((k) => `"${k}"`).join(', ')}. Use ${SECTIONS}`);
  }
  const sections = loaded as { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown; web?: unknown };
  try {
    return {
      env: sections.env ?? {},
      data: sections.data ?? {},
      databases: parseDatabases(sections.databases),
      web: parseWebConfig(sections.web),
    };
  } catch (e) {
    throw new UsageError(`${file}: ${(e as Error).message}`);
  }
}

/** Loads "datasets/subscribers.csv" or "datasets/subscribers.yaml#active_wallet" relative to baseDir. */
export async function loadDataset(ref: string, baseDir: string): Promise<DataRow[]> {
  const { file, selector } = splitDataRef(ref);
  const text = await readFile(resolve(baseDir, file), 'utf8').catch(() => {
    throw new DatasetError(`Dataset file not found: ${file} (looked in ${baseDir})`);
  });
  return parseDatasetText(text, file, selector);
}

const SYMBOL: Record<StepStatus, [number, string]> = {
  passed: [32, '✓'],
  failed: [31, '✗'],
  error: [31, '!'],
  skipped: [90, '-'],
  not_compiled: [33, '?'],
};

/** One step as printed by cw run, with its message on the next line when it did not pass. */
export function stepLine(s: StepResult, io: Io, indent = ''): string {
  const [code, sym] = SYMBOL[s.status];
  const phase = s.phase === 'steps' ? '' : paint(io, 90, `(${s.phase}) `);
  const label = s.label ? ` ${paint(io, 90, s.label)}` : '';
  const timing = s.status === 'skipped' ? '' : paint(io, 90, ` ${s.durationMs} ms`);
  const tries = s.attempts > 1 ? paint(io, 90, ` after ${s.attempts} attempts`) : '';
  const head = `${indent}${paint(io, code, sym)} ${phase}${s.id} [${CHANNEL_LABELS[s.channel]}]${label}${timing}${tries}`;
  return s.message && s.status !== 'passed' ? `${head}\n${indent}    ${paint(io, code, s.message)}` : head;
}
