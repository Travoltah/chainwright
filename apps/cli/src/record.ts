/**
 * cw record <flow file> [options]: opens a browser, records what a person does as a web step, and writes it into the
 * flow file (a new file, or a new step at the end of the steps). Documented in docs/guides/cli.md and docs/guides/web.md.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { recordInBrowser, type RecordedEvent, type Recording } from '@chainwright/engine';
import { describeTarget, parseFlow, RecordedFlowError, recordedFlowText, recordedStepId, STEP_ID_PATTERN, type Target } from '@chainwright/flow-schema';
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
  if (existing !== undefined && !parseFlow(existing).flow) {
    for (const i of parseFlow(existing).issues.filter((x) => x.level === 'error')) io.err(`    ${opts.file}:${i.line ?? 1}  ${i.path ? `${i.path}: ` : ''}${i.message}`);
    io.err(`${opts.file} has errors; fix them before recording into it (see cw validate), or record into a new file.`);
    return EXIT.failed;
  }
  try {
    recordedStepId(existing, opts.file, opts.step);
  } catch (e) {
    if (e instanceof RecordedFlowError) throw new UsageError(e.message);
    throw e;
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
  let text: string;
  let stepId: string;
  try {
    ({ text, stepId } = recordedFlowText({ ...(existing !== undefined ? { existing } : {}), file: opts.file, ...(opts.step ? { stepId: opts.step } : {}), actions: recording.actions, today: new Date().toISOString().slice(0, 10) }));
  } catch (e) {
    if (!(e instanceof RecordedFlowError)) throw e;
    io.err(e.message);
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
