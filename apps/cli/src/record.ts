/**
 * cw record <flow file> [options]: opens a browser, records what a person does as a web step, and writes it into the
 * flow file (a new file, or a new step at the end of the steps). Documented in docs/guides/cli.md and docs/guides/web.md.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';
import { actionsYaml, recordInBrowser, type RecordedEvent, type Recording } from '@chainwright/engine';
import { describeTarget, FLOW_ID_PATTERN, parseFlow, STEP_ID_PATTERN, type Target } from '@chainwright/flow-schema';
import { EXIT, UsageError, emptyEnvFile, loadEnvFile, paint, type Io } from './shared.js';

interface RecordArgs {
  file: string;
  url?: string;
  envFile?: string;
  step?: string;
}

function parseRecordArgs(args: string[]): RecordArgs {
  const out: RecordArgs = { file: '' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (what: string): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs ${what}`);
      return v;
    };
    if (a === '--url') out.url = value('the page to start on: a URL, or a path such as /login with web.baseUrl');
    else if (a === '--env-file') out.envFile = value('a file name');
    else if (a === '--step') {
      const v = value('a step id, e.g. add_todo');
      if (!STEP_ID_PATTERN.test(v)) throw new UsageError(`--step "${v}" is not a step id: start with a lowercase letter and use lowercase letters, digits and underscores`);
      out.step = v;
    } else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
    else if (!out.file) out.file = a;
    else throw new UsageError(`cw record takes one flow file; got "${out.file}" and "${a}"`);
  }
  if (!out.file) throw new UsageError('cw record needs a flow file, for example: cw record flows/todo.flow.yaml --url https://demo.playwright.dev/todomvc');
  if (!out.file.endsWith('.flow.yaml') && !out.file.endsWith('.flow.yml')) throw new UsageError(`${out.file} should end in .flow.yaml`);
  return out;
}

/** One recorded event in a line, as it happens: `click button "Add"`. */
function eventLine(e: RecordedEvent): string {
  const t = e.target ? describeTarget(e.target as Target) : 'the page';
  switch (e.kind) {
    case 'fill':
      return `type into ${t}`;
    case 'press':
      return `press ${e.key} in ${t}`;
    case 'select':
      return `choose "${e.option}" in ${t}`;
    default:
      return `${e.kind} ${t}`;
  }
}

/** A flow id and title from a file name: todo-app.flow.yaml -> recorded.todo-app, "Todo app". */
function namesFromFile(file: string): { id: string; title: string } {
  const stem = basename(file).replace(/\.flow\.ya?ml$/, '');
  const words = stem.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const slug = words.join('-').replace(/^[^a-z]+/, '');
  const id = `recorded.${slug || 'flow'}`;
  const title = words.length ? words.join(' ').replace(/^./, (c) => c.toUpperCase()) : 'Recorded flow';
  return { id: FLOW_ID_PATTERN.test(id) ? id : 'recorded.flow', title };
}

function stepYaml(id: string, recording: Recording, indent: string, today: string): string {
  return [
    `${indent}# Recorded with cw record on ${today}. Add checks (expect) for what should be true afterwards.`,
    `${indent}- id: ${id}`,
    `${indent}  channel: web`,
    `${indent}  actions:`,
    actionsYaml(recording.actions, `${indent}    `),
  ].join('\n');
}

export async function recordCommand(args: string[], io: Io): Promise<number> {
  const opts = parseRecordArgs(args);
  const path = resolve(io.cwd, opts.file);
  const envFile = opts.envFile ? await loadEnvFile(opts.envFile, io.cwd) : emptyEnvFile();
  const web = envFile.web;
  const start = opts.url ?? web.baseUrl;
  if (!start) throw new UsageError('cw record needs a page to start on: --url https://shop.example.com/login, or web.baseUrl in --env-file');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(start) && !web.baseUrl) throw new UsageError(`"${start}" is a relative path. Set web.baseUrl in the environment file, or use a full URL`);

  // Check the file before opening the browser, so no recording is lost to a mistake found afterwards.
  const existing = await readFile(path, 'utf8').catch(() => undefined);
  let stepId = opts.step ?? 'recorded';
  if (existing !== undefined) {
    const parsed = parseFlow(existing);
    if (!parsed.flow) {
      for (const i of parsed.issues.filter((x) => x.level === 'error')) io.err(`    ${opts.file}:${i.line ?? 1}  ${i.path ? `${i.path}: ` : ''}${i.message}`);
      io.err(`${opts.file} has errors; fix them before recording into it (see cw validate), or record into a new file.`);
      return EXIT.failed;
    }
    const ids = new Set([...parsed.flow.setup, ...parsed.flow.steps, ...parsed.flow.teardown].map((s) => s.id));
    if (opts.step && ids.has(opts.step)) throw new UsageError(`${opts.file} already has a step "${opts.step}". Choose another id with --step.`);
    for (let n = 2; ids.has(stepId); n++) stepId = `recorded_${n}`;
  }

  io.out(`Recording in a new browser window, starting at ${start}.`);
  io.out('Use the site as a person would: click, type, choose. Close the window (or press Ctrl+C here) to finish.');
  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((r) => (stop = r));
  const onSigint = (): void => stop();
  process.once('SIGINT', onSigint);
  let recording: Recording;
  try {
    const record = io.recordBrowser ?? recordInBrowser;
    recording = await record({ url: start, web, until: stopped, onEvent: (e) => io.out(`  ${paint(io, 90, eventLine(e))}`) });
  } catch (e) {
    throw new UsageError((e as Error).message);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }

  if (recording.actions.length <= 1) {
    io.out(`Nothing was recorded after opening the page; ${opts.file} was not changed.`);
    return EXIT.ok;
  }
  const today = new Date().toISOString().slice(0, 10);
  let text: string;
  if (existing === undefined) {
    const { id, title } = namesFromFile(opts.file);
    text = [`flow: ${title}`, `id: ${id}`, 'steps:', stepYaml(stepId, recording, '  ', today), ''].join('\n');
  } else {
    // A new step at the end of `steps:`, indented like the others; the rest of the file is kept as it is.
    const doc = parseDocument(existing);
    const steps = isMap(doc.contents) ? doc.contents.get('steps', true) : undefined;
    if (!isSeq(steps) || steps.flow || !steps.range || steps.items.length === 0) {
      throw new UsageError(`cw record adds a step to a "steps:" list written one item per line; ${opts.file} writes it another way. Record into a new file instead.`);
    }
    const firstAt = (steps.items[0] as { range?: [number, number, number] }).range?.[0] ?? steps.range[0];
    const lineStart = existing.lastIndexOf('\n', firstAt) + 1;
    const indent = ' '.repeat(Math.max(0, existing.indexOf('-', lineStart) - lineStart));
    const at = steps.range[1];
    const before = existing.slice(0, at).replace(/\s*$/, '');
    text = `${before}\n${stepYaml(stepId, recording, indent, today)}\n${existing.slice(at).replace(/^\s*\n?/, '')}`;
    if (!text.endsWith('\n')) text += '\n';
  }
  const check = parseFlow(text);
  if (!check.flow) {
    for (const i of check.issues.filter((x) => x.level === 'error')) io.err(`    line ${i.line ?? 1}  ${i.message}`);
    io.err('The recorded step did not make a valid flow, so nothing was written. Please report this with the steps you took.');
    return EXIT.failed;
  }
  await writeFile(path, text);
  io.out('');
  io.out(`${paint(io, 32, '✓')} Saved ${recording.actions.length} actions as step "${stepId}" in ${opts.file}.`);
  if (recording.secrets.length) {
    io.out(
      `Typed values that looked like secrets were not written; the step uses ${recording.secrets.map((s) => `\${secrets.${s}}`).join(', ')}. ` +
        `Set ${recording.secrets.map((s) => `CW_SECRET_${s.toUpperCase()}`).join(', ')} before running it.`,
    );
  }
  io.out(`Add checks of what should be true (expect), then run it: cw run ${opts.file}${opts.envFile ? ` --env-file ${opts.envFile}` : ''}`);
  return EXIT.ok;
}
