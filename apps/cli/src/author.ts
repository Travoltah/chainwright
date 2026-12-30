/**
 * cw author <flow file> [options]: compile plain-English steps with the AI Author.
 * Shows the proposal by default; --write saves it. Documented in docs/guides/ai-author.md.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { authorFlow, createCompiler, readFigmaDesign, type CompilerOptions, type Effort, type Grounding, type StepAuthorResult } from '@chainwright/author';
import { EFFORTS, PROVIDERS, type ProviderName } from '@chainwright/llm';
import { CHANNEL_LABELS, parseFlow, type Channel } from '@chainwright/flow-schema';
import { FlowExplorer, WebAdapter } from '@chainwright/engine';
import { loadFlowFile } from './flows.js';
import { EXIT, UsageError, emptyEnvFile, loadEnvFile, paint, secretsFromEnv, type Io } from './shared.js';

const MAX_SPEC_CHARS = 400_000;

interface AuthorArgs {
  file: string;
  steps: string[];
  write: boolean;
  envFile?: string;
  page?: string;
  explore: boolean;
  spec?: string;
  figma?: string;
  provider?: ProviderName;
  baseUrl?: string;
  gateway?: string;
  project?: string;
  apiKeyEnv?: string;
  model?: string;
  effort?: Effort;
  json: boolean;
}

function parseAuthorArgs(args: string[]): AuthorArgs {
  const out: AuthorArgs = { file: '', steps: [], write: false, explore: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (what: string): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs ${what}`);
      return v;
    };
    if (a === '--step') out.steps.push(value('a step id'));
    else if (a === '--write') out.write = true;
    else if (a === '--env-file') out.envFile = value('a file name');
    else if (a === '--page') out.page = value('a URL or a path such as /login');
    else if (a === '--explore') out.explore = true;
    else if (a === '--spec') out.spec = value('an API definition file, e.g. openapi.yaml');
    else if (a === '--figma') out.figma = value('a Figma link, e.g. https://www.figma.com/design/<key>/<name>');
    else if (a === '--model') out.model = value('a model id, e.g. claude-opus-5-5');
    else if (a === '--provider') {
      const v = value(`one of ${PROVIDERS.join(', ')}`);
      if (!PROVIDERS.includes(v as ProviderName)) throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}; got "${v}"`);
      out.provider = v as ProviderName;
    } else if (a === '--gateway') out.gateway = value('the LLM gateway URL, e.g. http://localhost:8090');
    else if (a === '--api-key-env') {
      const v = value('the name of the environment variable holding the key, e.g. NVIDIA_API_KEY');
      if (!/^[A-Z_][A-Z0-9_]*$/.test(v)) throw new UsageError(`--api-key-env takes the name of an environment variable, such as NVIDIA_API_KEY, not the key itself`);
      out.apiKeyEnv = v;
    } else if (a === '--project') out.project = value('a project slug, e.g. payments');
    else if (a === '--base-url') out.baseUrl = value('the API root of an OpenAI-compatible server, e.g. http://localhost:11434/v1');
    else if (a === '--effort') {
      const v = value(`one of ${EFFORTS.join(', ')}`);
      if (!EFFORTS.includes(v as Effort)) throw new UsageError(`--effort must be one of ${EFFORTS.join(', ')}; got "${v}"`);
      out.effort = v as Effort;
    } else if (a === '--json') out.json = true;
    else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else if (!out.file) out.file = a;
    else throw new UsageError(`cw author takes one flow file; got "${out.file}" and "${a}"`);
  }
  if (!out.file) throw new UsageError('cw author needs a flow file, for example: cw author flows/payments/cash-out.flow.yaml');
  return out;
}

function indent(text: string, by: string): string {
  return text
    .split('\n')
    .map((l) => by + l)
    .join('\n');
}

export async function authorCommand(args: string[], io: Io): Promise<number> {
  const opts = parseAuthorArgs(args);
  const path = resolve(io.cwd, opts.file);
  const source = await readFile(path, 'utf8').catch(() => {
    throw new UsageError(`Flow file not found: ${opts.file}`);
  });
  const parsed = parseFlow(source);
  if (!parsed.flow) {
    for (const i of parsed.issues.filter((x) => x.level === 'error')) io.err(`    ${opts.file}:${i.line ?? 1}  ${i.path ? `${i.path}: ` : ''}${i.message}`);
    io.err(`${opts.file} has errors; fix them before using the Author (see cw validate).`);
    return EXIT.failed;
  }

  const envFile = opts.envFile ? await loadEnvFile(opts.envFile, io.cwd) : emptyEnvFile();
  const loaded = await loadFlowFile(path, io);
  const dataColumns = [...new Set([...Object.keys(envFile.data), ...(loaded.rows ?? []).flatMap((r) => Object.keys(r))])];

  // Grounding: the real page for web steps, the API definition for api steps.
  const grounding: Grounding = {};
  if (opts.page) {
    const web = new WebAdapter(envFile.web);
    try {
      if (!opts.json) io.out(`Reading ${opts.page} to ground web steps in the real page…`);
      grounding.page = await web.snapshot(opts.page);
    } catch (e) {
      throw new UsageError((e as Error).message);
    } finally {
      await web.close();
    }
  }
  if (opts.spec) {
    const text = await readFile(resolve(io.cwd, opts.spec), 'utf8').catch(() => {
      throw new UsageError(`API definition not found: ${opts.spec}`);
    });
    if (text.length > MAX_SPEC_CHARS) {
      throw new UsageError(`${opts.spec} is too large to send (${text.length} characters, limit ${MAX_SPEC_CHARS}). Pass a smaller file with just the endpoints this flow uses.`);
    }
    grounding.apiSpec = { name: basename(opts.spec), text };
  }
  if (opts.figma) {
    // The token is a secret: CW_SECRET_FIGMA_TOKEN, as `${secrets.figma_token}` is for runs (ADR 0058).
    const token = secretsFromEnv(io.env).figma_token;
    if (!token) {
      throw new UsageError('--figma needs a Figma personal access token in CW_SECRET_FIGMA_TOKEN. Create one in Figma (Settings, Security) with "File content: read" access.');
    }
    if (!opts.json) io.out(`Reading the Figma design to ground web steps in it…`);
    try {
      grounding.design = await readFigmaDesign({ link: opts.figma, token, ...(io.env.CW_FIGMA_API_URL ? { apiUrl: io.env.CW_FIGMA_API_URL } : {}) });
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  }

  const compilerOptions: CompilerOptions = {
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    ...(opts.project ? { project: opts.project } : {}),
    ...(opts.apiKeyEnv ? { apiKeyEnv: opts.apiKeyEnv } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.effort ? { effort: opts.effort } : {}),
  };
  let compiler;
  try {
    compiler = io.makeCompiler ? io.makeCompiler(compilerOptions) : createCompiler(compilerOptions, io.env);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const channelOf = new Map(
    [...parsed.flow.setup, ...parsed.flow.steps, ...parsed.flow.teardown].map((s) => [s.id, s.channel as Channel]),
  );

  if (!opts.json) io.out(`Author: ${paint(io, 1, parsed.flow.flow)} (${opts.file}) with ${compiler.model}`);
  // Exploring runs the earlier steps for real, with the first data row (ADR 0039).
  const explorer = opts.explore
    ? new FlowExplorer({
        web: envFile.web,
        databases: envFile.databases,
        ussd: envFile.ussd,
        sms: envFile.sms,
        mobile: envFile.mobile,
        env: envFile.env,
        data: { ...envFile.data, ...(loaded.rows?.[0] ?? {}) },
        secrets: secretsFromEnv(io.env),
      })
    : undefined;
  if (explorer && !opts.json) {
    io.out(
      paint(io, 33, `Exploring: earlier steps run for real${envFile.web.baseUrl ? ` against ${envFile.web.baseUrl}` : ''} to find each web step's page and each mobile step's screen. Cleanup steps are not run; use a test environment.`),
    );
  }
  let outcome;
  try {
    outcome = await authorFlow(source, {
      compiler,
      stepIds: opts.steps,
      available: {
        envKeys: Object.keys(envFile.env),
        dataColumns,
        connections: Object.keys(envFile.databases ?? {}),
        ...(envFile.ussd ? { ussd: { serviceCode: envFile.ussd.serviceCode, msisdn: envFile.ussd.msisdn } } : {}),
      },
      grounding: { '*': grounding },
      ...(explorer ? { explorer } : {}),
      onStep: (e) => {
        if (!opts.json && e.type === 'start') io.out(`\n${paint(io, 90, `Compiling ${e.id}…`)}`);
        if (!opts.json && e.type === 'end') printResult(e.result, channelOf.get(e.result.id), io);
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  } finally {
    await explorer?.close();
  }

  if (outcome.results.length === 0) {
    if (!opts.json) io.out('\nNothing to compile: every step already has channel details. Use --step <id> to compile one again.');
    else io.out('[]');
    return EXIT.ok;
  }
  if (outcome.changed && opts.write) await writeFile(path, outcome.source, 'utf8');

  if (opts.json) {
    io.out(JSON.stringify(outcome.results, null, 2));
  } else {
    const n = (s: StepAuthorResult['status']): number => outcome.results.filter((r) => r.status === s).length;
    io.out('');
    io.out(`${n('compiled')} compiled, ${n('needs_info')} need information, ${n('failed')} failed`);
    if (outcome.changed) {
      io.out(
        opts.write
          ? `Saved to ${opts.file}. Review the changes (git diff), then run: cw run ${opts.file}`
          : 'This is a proposal. Run again with --write to save it to the file.',
      );
    }
  }
  if (outcome.results.some((r) => r.status === 'failed')) return EXIT.failed;
  if (outcome.results.some((r) => r.status === 'needs_info')) return EXIT.incomplete;
  return EXIT.ok;
}

function printResult(r: StepAuthorResult, channel: Channel | undefined, io: Io): void {
  const where = `${r.id} [${channel ? CHANNEL_LABELS[channel] : '?'}]`;
  const conf = r.confidence !== undefined ? ` confidence ${r.confidence.toFixed(2)}` : '';
  if (r.status === 'compiled') {
    io.out(`${paint(io, 32, '✓')} ${where} compiled${paint(io, 90, `${conf}${r.attempts > 1 ? `, after ${r.attempts} attempts` : ''}`)}`);
    if (r.yaml) io.out(indent(r.yaml, '    '));
    if (r.confidence !== undefined && r.confidence < 0.6) {
      io.out(`    ${paint(io, 33, 'Low confidence: check the element names against the page, or rerun with --page or --explore.')}`);
    }
  } else if (r.status === 'needs_info') {
    io.out(`${paint(io, 33, '?')} ${where} needs information. Add it to the intent, then run cw author again:`);
    for (const q of r.questions) io.out(`    - ${q}`);
  } else {
    io.out(`${paint(io, 31, '✗')} ${where} could not be compiled${r.attempts ? ` after ${r.attempts} attempt(s)` : ''}:`);
    for (const e of r.errors) io.out(`    ${paint(io, 31, e)}`);
  }
  if (r.grounding) io.out(`    ${paint(io, 90, `Page: ${r.grounding}`)}`);
  if (r.notes) io.out(`    ${paint(io, 90, `Note: ${r.notes}`)}`);
  for (const w of r.warnings) io.out(`    ${paint(io, 33, `warning: ${w}`)}`);
}
