/**
 * The `cw` command. Usage is documented in docs/guides/cli.md. Keep the two in sync.
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { CHANNEL_LABELS, parseFlow, type Issue } from '@chainwright/flow-schema';
import {
  createDefaultAdapters,
  parseDatabases,
  runFlow,
  toJUnitXml,
  type DatabaseConfig,
  type StepResult,
  type StepStatus,
} from '@chainwright/engine';

export const VERSION = '0.1.0';

export const EXIT = { ok: 0, failed: 1, usage: 2, incomplete: 3 } as const;

export const HELP = `Chainwright ${VERSION}: test whole business processes across channels.

Usage
  cw validate [paths...]          Check flow files (*.flow.yaml) for mistakes
  cw run <file> [options]         Run one flow file

Run options
  --env-file <file>   YAML or JSON with env:, data: and databases: sections for this environment
  --junit <file>      Also write a JUnit XML report (for Jenkins, GitHub Actions, GitLab)
  --json              Print the full result as JSON instead of the step list

Secrets
  Set CW_SECRET_<NAME> environment variables. CW_SECRET_PIN becomes \${secrets.pin}.
  Secret values are masked as •••• in all output and reports.

Exit codes
  0 passed   1 failed or invalid   2 usage error   3 incomplete (plain-English steps not compiled yet)

Docs: docs/guides/cli.md
`;

export interface Io {
  out(line: string): void;
  err(line: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  color: boolean;
}

function paint(io: Io, code: number, text: string): string {
  return io.color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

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

class UsageError extends Error {}

function describeIssue(rel: string, i: Issue, io: Io): string {
  const level = i.level === 'error' ? paint(io, 31, 'error  ') : paint(io, 33, 'warning');
  const where = i.path ? `${i.path}: ` : '';
  return `    ${rel}:${i.line ?? 1}  ${level}  ${where}${i.message}`;
}

export async function validateCommand(paths: string[], io: Io): Promise<number> {
  const files = await findFlowFiles(paths.length ? paths : ['.'], io.cwd);
  if (files.length === 0) {
    io.err(`No *.flow.yaml files found in: ${(paths.length ? paths : ['.']).join(', ')}`);
    return EXIT.usage;
  }
  let errors = 0;
  let warnings = 0;
  for (const file of files) {
    const rel = relative(io.cwd, file) || file;
    const { issues } = parseFlow(await readFile(file, 'utf8'));
    const e = issues.filter((i) => i.level === 'error').length;
    errors += e;
    warnings += issues.length - e;
    const mark = e > 0 ? paint(io, 31, '✗') : issues.length > 0 ? paint(io, 33, '!') : paint(io, 32, '✓');
    io.out(`${mark} ${rel}`);
    for (const i of issues) io.out(describeIssue(rel, i, io));
  }
  io.out('');
  io.out(`${files.length} file(s) checked: ${errors} error(s), ${warnings} warning(s)`);
  return errors > 0 ? EXIT.failed : EXIT.ok;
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

interface RunArgs {
  file: string;
  envFile?: string;
  junit?: string;
  json: boolean;
}

function parseRunArgs(args: string[]): RunArgs {
  let file: string | undefined;
  let envFile: string | undefined;
  let junit: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a file name`);
      return v;
    };
    if (a === '--env-file') envFile = value();
    else if (a === '--junit') junit = value();
    else if (a === '--json') json = true;
    else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else if (file === undefined) file = a;
    else throw new UsageError(`cw run takes one flow file; got "${file}" and "${a}"`);
  }
  if (!file) throw new UsageError('cw run needs a flow file, for example: cw run examples/flows/public-api-smoke.flow.yaml');
  return { file, envFile, junit, json };
}

const SYMBOL: Record<StepStatus, [number, string]> = {
  passed: [32, '✓'],
  failed: [31, '✗'],
  error: [31, '!'],
  skipped: [90, '-'],
  not_compiled: [33, '?'],
};

function stepLine(s: StepResult, io: Io): string {
  const [code, sym] = SYMBOL[s.status];
  const phase = s.phase === 'steps' ? '' : paint(io, 90, `(${s.phase}) `);
  const label = s.label ? ` ${paint(io, 90, s.label)}` : '';
  const timing = s.status === 'skipped' ? '' : paint(io, 90, ` ${s.durationMs} ms`);
  const tries = s.attempts > 1 ? paint(io, 90, ` after ${s.attempts} attempts`) : '';
  const head = `${paint(io, code, sym)} ${phase}${s.id} [${CHANNEL_LABELS[s.channel]}]${label}${timing}${tries}`;
  return s.message && s.status !== 'passed' ? `${head}\n    ${paint(io, code, s.message)}` : head;
}

interface EnvFile {
  env: Record<string, unknown>;
  data: Record<string, unknown>;
  databases: Record<string, DatabaseConfig>;
}

function emptyEnvFile(): EnvFile {
  return { env: {}, data: {}, databases: {} };
}

const ENV_FILE_KEYS = new Set(['env', 'data', 'databases']);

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
    throw new UsageError(`${file} must contain env:, data: or databases: sections`);
  }
  const unknown = Object.keys(loaded).filter((k) => !ENV_FILE_KEYS.has(k));
  if (unknown.length) {
    throw new UsageError(`${file}: unknown section ${unknown.map((k) => `"${k}"`).join(', ')}. Use env:, data: or databases:`);
  }
  const sections = loaded as { env?: Record<string, unknown>; data?: Record<string, unknown>; databases?: unknown };
  let databases: Record<string, DatabaseConfig>;
  try {
    databases = parseDatabases(sections.databases);
  } catch (e) {
    throw new UsageError(`${file}: ${(e as Error).message}`);
  }
  return { env: sections.env ?? {}, data: sections.data ?? {}, databases };
}

export async function runCommand(args: string[], io: Io): Promise<number> {
  const opts = parseRunArgs(args);
  const path = resolve(io.cwd, opts.file);
  const source = await readFile(path, 'utf8').catch(() => {
    throw new UsageError(`Flow file not found: ${opts.file}`);
  });
  const { flow, issues } = parseFlow(source);
  const rel = relative(io.cwd, path) || path;
  for (const i of issues) io.err(describeIssue(rel, i, io));
  if (!flow) {
    io.err(`${rel} has errors; fix them before running (see cw validate).`);
    return EXIT.failed;
  }

  const { env, data, databases } = opts.envFile ? await loadEnvFile(opts.envFile, io.cwd) : emptyEnvFile();
  const secrets = secretsFromEnv(io.env);
  const adapters = createDefaultAdapters({ databases, secrets });

  if (!opts.json) io.out(`Running ${paint(io, 1, flow.flow)} (${rel})`);
  const result = await runFlow(flow, {
    env,
    data,
    secrets,
    adapters,
    onEvent: (e) => {
      if (!opts.json && e.type === 'step:end') io.out(stepLine(e.result, io));
    },
  }).finally(() => adapters.close());

  if (opts.junit) {
    await writeFile(resolve(io.cwd, opts.junit), toJUnitXml(result), 'utf8');
  }
  if (opts.json) {
    io.out(JSON.stringify(result, null, 2));
  } else {
    const n = (s: StepStatus): number => result.steps.filter((r) => r.status === s).length;
    const colour = result.status === 'passed' ? 32 : result.status === 'failed' ? 31 : 33;
    io.out('');
    io.out(
      `${paint(io, colour, `Run ${result.status}`)}: ${n('passed')} passed, ${n('failed') + n('error')} failed, ${n('not_compiled')} not compiled, ${n('skipped')} skipped in ${(result.durationMs / 1000).toFixed(1)} s`,
    );
    if (opts.junit) io.out(`JUnit report written to ${opts.junit}`);
  }
  return result.status === 'passed' ? EXIT.ok : result.status === 'incomplete' ? EXIT.incomplete : EXIT.failed;
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP);
        return EXIT.ok;
      case 'version':
      case '--version':
      case '-v':
        io.out(VERSION);
        return EXIT.ok;
      case 'validate':
        return await validateCommand(rest, io);
      case 'run':
        return await runCommand(rest, io);
      default:
        io.err(`Unknown command "${command}". Run "cw help" to see the commands.`);
        return EXIT.usage;
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(e.message);
      return EXIT.usage;
    }
    throw e;
  }
}
