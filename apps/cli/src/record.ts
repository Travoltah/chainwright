/**
 * cw record <flow file> [options]: opens a browser, records what a person does as a web step, and writes it into the
 * flow file (a new file, or a new step at the end of the steps). Documented in docs/guides/cli.md and docs/guides/web.md.
 * With --mobile it records a mobile step instead: the person picks what to do from the device's screen, listed here,
 * and cw does it through Appium (ADR 0062, docs/guides/mobile.md).
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MobileRecorder, MobileRecordingError, recordInBrowser, type MobileScreen, type RecordedEvent, type Recording } from '@chainwright/engine';
import { describeTarget, parseFlow, RecordedFlowError, recordedFlowText, recordedStepId, STEP_ID_PATTERN, type Target } from '@chainwright/flow-schema';
import { EXIT, UsageError, emptyEnvFile, loadEnvFile, paint, secretsFromEnv, type Io } from './shared.js';

interface RecordArgs {
  file: string;
  url?: string;
  envFile?: string;
  step?: string;
  mobile?: boolean;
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
    else if (a === '--mobile') out.mobile = true;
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
  if (out.mobile && out.url) throw new UsageError('--url is for web recordings; a mobile recording starts the app named in the mobile: section of --env-file');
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
  if (opts.mobile) {
    if (!envFile.mobile) throw new UsageError('cw record --mobile needs --env-file with a mobile: section naming the Appium server and the app (see docs/guides/mobile.md)');
    if (!io.readLine) throw new UsageError('cw record --mobile reads what to do from the terminal, or from lines piped into it');
  } else {
    if (!start) throw new UsageError('cw record needs a page to start on: --url https://shop.example.com/login, or web.baseUrl in --env-file');
    if (!/^[a-z][a-z0-9+.-]*:/i.test(start) && !web.baseUrl) throw new UsageError(`"${start}" is a relative path. Set web.baseUrl in the environment file, or use a full URL`);
  }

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

  let recording: Recording | undefined;
  if (opts.mobile && envFile.mobile && io.readLine) {
    recording = await recordMobile(new MobileRecorder(envFile.mobile, secretsFromEnv(io.env)), io.readLine, io);
    if (!recording) {
      io.out(`Recording cancelled; ${opts.file} was not changed.`);
      return EXIT.ok;
    }
  } else {
    io.out(`Recording in a new browser window, starting at ${start}.`);
    io.out('Use the site as a person would: click, type, choose. Close the window (or press Ctrl+C here) to finish.');
    let stop: () => void = () => undefined;
    const stopped = new Promise<void>((r) => (stop = r));
    const onSigint = (): void => stop();
    process.once('SIGINT', onSigint);
    try {
      const record = io.recordBrowser ?? recordInBrowser;
      recording = await record({ url: start ?? '', web, until: stopped, onEvent: (e) => io.out(`  ${paint(io, 90, eventLine(e))}`) });
    } catch (e) {
      throw new UsageError((e as Error).message);
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
  }

  if (recording.actions.length <= 1) {
    io.out(`Nothing was recorded after ${opts.mobile ? 'starting the app' : 'opening the page'}; ${opts.file} was not changed.`);
    return EXIT.ok;
  }
  let text: string;
  let stepId: string;
  try {
    ({ text, stepId } = recordedFlowText({ ...(existing !== undefined ? { existing } : {}), file: opts.file, ...(opts.step ? { stepId: opts.step } : {}), ...(opts.mobile ? { channel: 'mobile' as const, timeout: MobileRecorder.FIRST_STEP_TIMEOUT } : {}), actions: recording.actions, today: new Date().toISOString().slice(0, 10) }));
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

const MOBILE_HELP = [
  'What to do, one per line:',
  '  tap <n>            tap element n (or just type the number)',
  '  type <n> <text>    type text into field n, replacing what it holds',
  '  instead of <n>, a name, text, hint or test id works too: tap Views, tap "1. Light Theme", type edit hello',
  '  back, enter, home, search   press that key',
  '  swipe <up|down|left|right>  swipe the screen; the finger moves that way',
  '  hide               hide the keyboard',
  '  list               read the screen again',
  '  done               save the recording',
  '  cancel             stop without saving',
];

const unquote = (s: string): string => s.replace(/^"(.*)"$/, '$1');

/** An element by its number on the list, or by what it is called. */
function pickNumber(recorder: MobileRecorder, which: string): number {
  return /^\d+$/.test(which) ? Number(which) : recorder.numberOf(which);
}

function showScreen(screen: MobileScreen, io: Io): void {
  io.out('');
  io.out(`On the screen${screen.app ? ` of ${screen.app}` : ''}:`);
  if (screen.choices.length === 0) io.out('  (nothing to pick; swipe, press back, or wait and list again)');
  for (const c of screen.choices) io.out(`  ${String(c.number).padStart(3)}. ${c.line}`);
}

/**
 * The mobile recording loop (ADR 0062): shows the screen's elements, does what the person picks, and repeats until
 * done (the recording) or cancel (undefined). Mistakes are explained and the recording goes on.
 */
async function recordMobile(recorder: MobileRecorder, readLine: NonNullable<Io['readLine']>, io: Io): Promise<Recording | undefined> {
  io.out('Starting the app on the device through Appium. The first start can take a minute.');
  try {
    await recorder.start();
  } catch (e) {
    await recorder.finish();
    throw new UsageError((e as Error).message);
  }
  for (const line of MOBILE_HELP) io.out(line);
  let screen: MobileScreen | undefined;
  try {
    for (;;) {
      if (!screen) {
        try {
          screen = await recorder.screen();
          showScreen(screen, io);
        } catch (e) {
          io.err(`Could not read the screen: ${(e as Error).message}`);
        }
      }
      const answer = await readLine('record> ');
      // The end of piped input, or Ctrl+D, saves what was recorded.
      if (answer === undefined) return await recorder.finish();
      const [word = '', ...rest] = answer.trim().split(/\s+/);
      const command = word.toLowerCase();
      if (!command) continue;
      if (command === 'done') return await recorder.finish();
      if (command === 'cancel') {
        await recorder.finish();
        return undefined;
      }
      if (command === 'help' || command === '?') {
        for (const l of MOBILE_HELP) io.out(l);
        continue;
      }
      if (command === 'list') {
        screen = undefined;
        continue;
      }
      let done: string;
      try {
        if (/^\d+$/.test(command) || command === 'tap') {
          const which = command === 'tap' ? answer.trim().slice(word.length).trim() : command;
          if (!which) throw new MobileRecordingError('Say which element to tap, by its number or name: tap 3, or tap "Log in"');
          done = await recorder.tap(pickNumber(recorder, unquote(which)));
        } else if (command === 'type') {
          // type <n | name | "a name"> <text>: the text is everything after, spaces kept.
          const m = /^\S+\s+("([^"]*)"|\S+)\s(.*)$/.exec(answer.trim());
          if (!m) throw new MobileRecordingError('Say which field to type into, then the text: type 2 hello, or type "Agent ID" A-204');
          done = await recorder.type(pickNumber(recorder, m[2] ?? (m[1] as string)), m[3] as string);
        } else if (command === 'back' || command === 'enter' || command === 'home' || command === 'search') {
          done = await recorder.press(command);
        } else if (command === 'swipe') {
          const d = rest[0]?.toLowerCase();
          if (d !== 'up' && d !== 'down' && d !== 'left' && d !== 'right') throw new MobileRecordingError('Say which way to swipe: swipe up, down, left or right');
          done = await recorder.swipe(d);
        } else if (command === 'hide') {
          done = await recorder.hideKeyboard();
        } else {
          throw new MobileRecordingError(`"${word}" is not something the recorder does; type help to see what it does`);
        }
      } catch (e) {
        if (!(e instanceof MobileRecordingError)) throw e;
        io.err(e.message);
        // An action that failed on the device can still have changed the screen.
        if (e.tried) screen = undefined;
        continue;
      }
      io.out(`  ${paint(io, 32, '✓')} ${done}`);
      screen = undefined;
    }
  } catch (e) {
    await recorder.finish();
    throw e;
  }
}
