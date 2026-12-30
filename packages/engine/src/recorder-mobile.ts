/**
 * The mobile recorder (build plan 19.6a, ADR 0062). Appium cannot see a person's own touches on a device, so the
 * recorder works the other way round: it lists the elements on the screen, does what the person picks (tap one, type
 * into one, press a key, swipe), and records each action with a target in the names people see. Every action is done
 * as a one-action mobile step through the mobile adapter, so a recording replays the way it was recorded.
 */
import { randomUUID } from 'node:crypto';
import { describeMobileAction, parseMobileAction, type MobileDirection, type MobileKey, type MobileTarget, type RecordedAction, type Step } from '@chainwright/flow-schema';
import { MobileAdapter, type MobileConfig } from './adapters/mobile.js';
import { describeScreen, findsOnlyNode, mobileTargetsFor, outlineLine } from './adapters/mobile-heal.js';
import { absoluteXPath, findAll, roleOf, type ScreenNode } from './adapters/mobile-screen.js';
import type { AdapterContext } from './adapters/types.js';
import { looksSecret, secretName, type Recording } from './recorder.js';

/** One element the person can pick, numbered from 1 on the screen it was read from. */
export interface MobileChoice {
  number: number;
  /** The element in a line, as the Author's outline shows it: `button "Log in" (testId login)`. */
  line: string;
  /** The target a recorded action uses: the most readable one that finds only this element. */
  target: MobileTarget;
  /** True for text fields, which can be typed into. */
  field: boolean;
  /** What a person can call it instead of its number: its name, text, label, hint and test id. */
  names: string[];
}

export interface MobileScreen {
  app: string;
  choices: MobileChoice[];
}

/** Why the recorder could not do what was asked, in plain words. The recording goes on. */
export class MobileRecordingError extends Error {
  constructor(
    message: string,
    /** True when the action was tried on the device, so the screen may have changed. */
    readonly tried = false,
  ) {
    super(message);
  }
}

/** The first steps' session start installs and opens the app, which can take a while on an emulator. */
const FIRST_ACTION_MS = 120_000;
const ACTION_MS = 30_000;
/** How long the screen may keep changing after an action before it is listed anyway. */
const SETTLE_MS = 5_000;

/** Field targets prefer the hint: a field's name becomes the typed text once something is typed into it. */
function targetsFor(e: Parameters<typeof mobileTargetsFor>[0], field: boolean): MobileTarget[] {
  const all = mobileTargetsFor(e);
  if (!field) return all;
  return [...all.filter((t) => t.placeholder !== undefined), ...all.filter((t) => t.placeholder === undefined)];
}

export class MobileRecorder {
  private readonly adapter: MobileAdapter;
  private readonly runId = `record-${randomUUID()}`;
  private readonly abort = new AbortController();
  private readonly actions: RecordedAction[] = [];
  private readonly secrets: string[] = [];
  /** The secret name given to each field, by its target, so typing into it again reuses the name. */
  private readonly secretFor = new Map<string, string>();
  private screenRead?: { root: ScreenNode; nodes: ScreenNode[]; choices: MobileChoice[] };
  private started = false;

  constructor(config: MobileConfig, secrets: Record<string, string> = {}, fetchImpl: typeof fetch = globalThis.fetch) {
    // Recording needs no pictures and no healing: the person sees the device, and the targets are new.
    this.adapter = new MobileAdapter({ ...config, screenshots: 'off', heal: 'off' }, secrets, fetchImpl);
  }

  /** Mobile recordings start with `launch`, which starts the Appium session: on an emulator that can take a minute. */
  static readonly FIRST_STEP_TIMEOUT = '2m';

  /** Starts the app (a new Appium session) and records `launch`. */
  async start(): Promise<void> {
    await this.run('launch', 'launch');
    this.started = true;
  }

  /** Reads the screen and numbers its elements; later taps and typing pick from this list. */
  async screen(): Promise<MobileScreen> {
    let read = await this.adapter.screen(this.runId, this.abort.signal);
    if (!read) throw new MobileRecordingError('The environment has no mobile: section');
    // After a tap the app may still be moving to the next screen: list it once two reads in a row agree.
    for (const until = Date.now() + SETTLE_MS; Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, 300));
      const again = await this.adapter.screen(this.runId, this.abort.signal);
      if (!again) break;
      const same = again.source === read.source;
      read = again;
      if (same) break;
    }
    const { root, platform } = read;
    const { nodes, elements } = describeScreen(root, platform);
    const choices: MobileChoice[] = [];
    const kept: ScreenNode[] = [];
    elements.forEach((e, i) => {
      const node = nodes[i] as ScreenNode;
      const field = roleOf(node, platform) === 'textbox';
      const candidates = targetsFor(e, field);
      let target = candidates.find((t) => findsOnlyNode(root, t, node, platform));
      // Several elements alike: the first readable target with its position among them.
      for (const t of candidates) {
        if (target) break;
        let nth = -1;
        try {
          nth = findAll(root, t, platform).indexOf(node);
        } catch {
          // A target this screen cannot read is skipped.
        }
        if (nth >= 0 && findsOnlyNode(root, { ...t, nth }, node, platform)) target = { ...t, nth };
      }
      // Nothing readable finds it: its place in the screen, as the web recorder falls back to a CSS path.
      target ??= { xpath: absoluteXPath(node) };
      kept.push(node);
      const names = [e.name, e.text, e.attributes['aria-label'], e.attributes['placeholder'], e.attributes['data-testid']].filter((x): x is string => Boolean(x));
      choices.push({ number: choices.length + 1, line: outlineLine(e, node), target, field, names: [...new Set(names)] });
    });
    this.screenRead = { root, nodes: kept, choices };
    return { app: read.app, choices };
  }

  private choice(n: number): MobileChoice {
    if (!this.screenRead) throw new MobileRecordingError('Read the screen first');
    const c = this.screenRead.choices[n - 1];
    if (!c) throw new MobileRecordingError(`There is no element ${n} on the screen; pick a number from 1 to ${this.screenRead.choices.length}`);
    return c;
  }

  /**
   * The number of the element a person calls by a name instead of its number: the one whose name, text, label, hint
   * or test id is exactly that (case ignored), else the one that contains it. Scripted recordings use names, because
   * numbers depend on what else the screen shows.
   */
  numberOf(name: string): number {
    if (!this.screenRead) throw new MobileRecordingError('Read the screen first');
    const want = name.trim().toLowerCase();
    const choices = this.screenRead.choices;
    for (const test of [(x: string) => x.toLowerCase() === want, (x: string) => x.toLowerCase().includes(want)]) {
      const found = choices.filter((c) => c.names.some(test));
      if (found.length === 1) return (found[0] as MobileChoice).number;
      if (found.length > 1) throw new MobileRecordingError(`"${name}" could be ${found.map((c) => c.number).join(', ')}; use the number`);
    }
    throw new MobileRecordingError(`Nothing on the screen is called "${name}"; use a number from the list, or list to read the screen again`);
  }

  /** Taps element `n` of the last screen read. Returns what was recorded, in words. */
  async tap(n: number): Promise<string> {
    const { target } = this.choice(n);
    const action = { tap: target };
    return this.run(action, action);
  }

  /** Types `value` into element `n`, replacing its text. Values that look like secrets are recorded as `${secrets.name}`. */
  async type(n: number, value: string): Promise<string> {
    const c = this.choice(n);
    if (!value) throw new MobileRecordingError('Type some text: type 2 hello');
    const node = this.screenRead?.nodes[n - 1];
    const hint = node?.attributes['hint'] || node?.attributes['placeholderValue'] || node?.attributes['content-desc'] || '';
    const id = (node?.attributes['resource-id'] ?? node?.attributes['name'] ?? '').replace(/^.*:id\//, '');
    const password = node?.attributes['password'] === 'true' || node?.attributes['type'] === 'XCUIElementTypeSecureTextField';
    const field = { type: password ? 'password' : 'text', hint, names: id, autocomplete: '' };
    let recorded = value;
    const key = JSON.stringify(c.target);
    if (looksSecret(value, field) || this.secretFor.has(key)) {
      let name = this.secretFor.get(key);
      if (!name) {
        name = secretName(hint || id, field.type, new Set(this.secrets));
        this.secretFor.set(key, name);
        this.secrets.push(name);
      }
      recorded = `\${secrets.${name}}`;
    }
    return this.run({ fill: { target: c.target, value } }, { fill: { target: c.target, value: recorded } });
  }

  /** Presses a device key: back, enter, home or search. */
  press(key: MobileKey): Promise<string> {
    return this.run({ press: key }, { press: key });
  }

  /** Swipes the screen: the finger moves in this direction. */
  swipe(direction: MobileDirection): Promise<string> {
    return this.run({ swipe: direction }, { swipe: direction });
  }

  hideKeyboard(): Promise<string> {
    return this.run('hideKeyboard', 'hideKeyboard');
  }

  /** The actions recorded so far, and the secret names used for typed secrets. */
  recording(): Recording {
    return { actions: [...this.actions], secrets: [...this.secrets] };
  }

  /** Ends the Appium session and returns the recording. */
  async finish(): Promise<Recording> {
    this.abort.abort();
    await this.adapter.close();
    return this.recording();
  }

  /** Does one action as a one-action mobile step and, when it passes, records it. The screen must be read again after. */
  private async run(done: RecordedAction, recorded: RecordedAction): Promise<string> {
    const step = { id: 'recording', channel: 'mobile', actions: [done] } as unknown as Step;
    const ctx: AdapterContext = {
      signal: this.abort.signal,
      timeoutMs: this.started ? ACTION_MS : FIRST_ACTION_MS,
      runId: this.runId,
      env: {},
      log: () => undefined,
    };
    this.screenRead = undefined;
    try {
      await this.adapter.execute(step, ctx);
    } catch (e) {
      throw new MobileRecordingError(`${(e as Error).message}. Nothing was recorded for it.`, true);
    }
    this.actions.push(recorded);
    return describeMobileAction(parseMobileAction(recorded));
  }
}
