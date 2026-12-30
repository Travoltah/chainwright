/**
 * Test helpers for other packages (`@chainwright/engine/testing`): a stand-in Appium server that answers the
 * WebDriver commands mobile steps use (ADR 0061), playing a small scripted app. Not for production use.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { absoluteXPath, parseScreen, type ScreenNode } from './adapters/mobile-screen.js';
import type { K6Command } from './adapters/perf.js';

/** A scripted app: draws its screen from its state, and changes state when an element is tapped or typed into. */
export interface StandInApp<S> {
  initial(): S;
  /** The page source for the state, as UiAutomator2 would give it. */
  screen(state: S): string;
  tap?(state: S, element: Record<string, string>): void;
  type?(state: S, element: Record<string, string>, text: string): void;
  /** The finger moved up (content scrolls down) or down. */
  swipe?(state: S, finger: 'up' | 'down' | 'left' | 'right'): void;
  key?(state: S, key: 'back' | number): void;
}

export interface AppiumStandIn {
  url: string;
  /** Every command, as "METHOD /path" with the session id shown as :id. */
  commands: string[];
  /** The capabilities each session asked for. */
  capabilities: Record<string, unknown>[];
  /** The Authorization header of each session start. */
  authorizations: (string | undefined)[];
  /** Sessions still open. */
  open(): number;
  close(): Promise<void>;
}

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
/** A 1×1 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function* nodes(n: ScreenNode): Generator<ScreenNode> {
  for (const c of n.children) {
    yield c;
    yield* nodes(c);
  }
}

/** Starts a stand-in Appium server on 127.0.0.1 for `app`. */
export async function startAppiumStandIn<S>(app: StandInApp<S>, options: { appPackage?: string } = {}): Promise<AppiumStandIn> {
  const sessions = new Map<string, { state: S; elements: Map<string, Record<string, string>> }>();
  const commands: string[] = [];
  const capabilities: Record<string, unknown>[] = [];
  const authorizations: (string | undefined)[] = [];
  let count = 0;

  const server: Server = createServer((req, res) => {
    const send = (status: number, value: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ value }));
    };
    const fail = (status: number, error: string, message: string): void => send(status, { error, message, stacktrace: '' });
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const body = req.method === 'POST' ? await bodyOf(req) : {};
      const m = /^\/session\/([^/]+)(\/.*)?$/.exec(path);
      commands.push(`${req.method} ${m ? `/session/:id${m[2] ?? ''}` : path}`);
      if (req.method === 'POST' && path === '/session') {
        const caps = ((body['capabilities'] as { alwaysMatch?: Record<string, unknown> } | undefined)?.alwaysMatch ?? {}) as Record<string, unknown>;
        capabilities.push(caps);
        authorizations.push(req.headers.authorization);
        const id = `s${++count}`;
        sessions.set(id, { state: app.initial(), elements: new Map() });
        return send(200, { sessionId: id, capabilities: { ...caps, appPackage: options.appPackage ?? caps['appium:appPackage'] ?? 'com.demo.agent' } });
      }
      const session = m ? sessions.get(m[1] as string) : undefined;
      if (!m || !session) return fail(404, 'invalid session id', 'A session is either terminated or not started');
      const rest = m[2] ?? '';
      const source = (): string => app.screen(session.state);
      if (req.method === 'DELETE' && rest === '') {
        sessions.delete(m[1] as string);
        return send(200, null);
      }
      if (req.method === 'GET' && rest === '/source') return send(200, source());
      if (req.method === 'GET' && rest === '/screenshot') return send(200, PNG);
      if (req.method === 'GET' && rest === '/window/rect') return send(200, { x: 0, y: 0, width: 1080, height: 1920 });
      if (req.method === 'POST' && rest === '/element') {
        const wanted = String(body['value'] ?? '');
        const found = [...nodes(parseScreen(source()))].find((n) => absoluteXPath(n) === wanted);
        if (!found) return fail(404, 'no such element', `An element could not be located on the page using the given search parameters (${wanted})`);
        const id = `e${session.elements.size + 1}`;
        session.elements.set(id, found.attributes);
        return send(200, { [ELEMENT]: id });
      }
      const el = /^\/element\/([^/]+)\/(click|clear|value)$/.exec(rest);
      if (req.method === 'POST' && el) {
        const attrs = session.elements.get(el[1] as string);
        if (!attrs) return fail(404, 'stale element reference', 'The element is no longer on the screen');
        if (el[2] === 'click') app.tap?.(session.state, attrs);
        if (el[2] === 'clear') app.type?.(session.state, attrs, '');
        if (el[2] === 'value') app.type?.(session.state, attrs, String(body['text'] ?? ''));
        return send(200, null);
      }
      if (req.method === 'POST' && rest === '/back') {
        app.key?.(session.state, 'back');
        return send(200, null);
      }
      if (req.method === 'POST' && rest === '/execute/sync') {
        const script = String(body['script'] ?? '');
        const args = ((body['args'] as unknown[] | undefined)?.[0] ?? {}) as Record<string, unknown>;
        if (script === 'mobile: pressKey') app.key?.(session.state, Number(args['keycode']));
        else if (script === 'mobile: hideKeyboard') return fail(500, 'unknown error', 'The software keyboard cannot be hidden');
        else if (script === 'mobile: clearApp' || script === 'mobile: terminateApp') session.state = app.initial();
        else if (script !== 'mobile: activateApp') return fail(404, 'unknown method', `Unknown mobile command "${script}"`);
        return send(200, null);
      }
      if (rest === '/actions') {
        if (req.method === 'POST') {
          const moves = (((body['actions'] as { actions: { type: string; x?: number; y?: number }[] }[] | undefined)?.[0]?.actions ?? []).filter((a) => a.type === 'pointerMove'));
          const [from, to] = [moves[0], moves[moves.length - 1]];
          if (from && to) {
            const dx = (to.x ?? 0) - (from.x ?? 0);
            const dy = (to.y ?? 0) - (from.y ?? 0);
            app.swipe?.(session.state, Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 'up' : 'down') : dx < 0 ? 'left' : 'right');
          }
        }
        return send(200, null);
      }
      return fail(404, 'unknown command', `The stand-in does not know ${req.method} ${rest}`);
    })().catch((e: unknown) => fail(500, 'unknown error', (e as Error).message));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    commands,
    capabilities,
    authorizations,
    open: () => sessions.size,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export interface AgentAppState {
  screen: 'sign-in' | 'home';
  agent: string;
  pin: string;
  problem: string;
  /** The first statement row shown. */
  scrolled: number;
}

/**
 * A small agent app for tests: sign in with an agent id and a PIN (the PIN 4321 is right), then a home screen with
 * the balance and a statement of 20 rows, 8 shown at a time.
 */
export function agentApp(options: { login?: string } = {}): StandInApp<AgentAppState> {
  const P = 'com.demo.agent';
  const node = (cls: string, attrs: Record<string, string>, children = ''): string => {
    const a = Object.entries({ class: cls, package: P, enabled: 'true', displayed: 'true', ...attrs })
      .map(([k, v]) => `${k}="${esc(v)}"`)
      .join(' ');
    return children ? `<${cls} ${a}>${children}</${cls}>` : `<${cls} ${a} />`;
  };
  return {
    initial: () => ({ screen: 'sign-in', agent: '', pin: '', problem: '', scrolled: 0 }),
    screen(s) {
      const body =
        s.screen === 'sign-in'
          ? [
              node('android.widget.TextView', { text: 'Agent sign-in', 'resource-id': `${P}:id/title`, bounds: '[0,100][1080,200]' }),
              node('android.widget.EditText', { text: s.agent, hint: 'Agent ID', 'resource-id': `${P}:id/agent`, bounds: '[40,300][1040,400]' }),
              node('android.widget.EditText', { text: '•'.repeat(s.pin.length), hint: 'PIN', password: 'true', 'resource-id': `${P}:id/pin`, bounds: '[40,450][1040,550]' }),
              node('android.widget.Button', { text: options.login ?? 'Log in', 'resource-id': `${P}:id/login`, enabled: String(s.agent !== ''), bounds: '[40,600][1040,700]' }),
              ...(s.problem ? [node('android.widget.TextView', { text: s.problem, 'resource-id': `${P}:id/problem`, bounds: '[40,750][1040,800]' })] : []),
            ].join('')
          : [
              node('android.widget.TextView', { text: `Welcome, ${s.agent}`, bounds: '[0,100][1080,200]' }),
              node('android.widget.TextView', { text: 'KES 12,500', 'content-desc': 'Balance', 'resource-id': `${P}:id/balance`, bounds: '[40,250][1040,350]' }),
              node('android.widget.Button', { text: 'Cash out', bounds: '[40,400][520,500]' }),
              node('android.widget.ImageButton', { 'content-desc': 'Help', bounds: '[560,400][1040,500]' }),
              node(
                'androidx.recyclerview.widget.RecyclerView',
                { 'resource-id': `${P}:id/statement`, bounds: '[0,550][1080,1900]' },
                Array.from({ length: 8 }, (_, i) => s.scrolled + i + 1)
                  .filter((n) => n <= 20)
                  .map((n) => node('android.widget.TextView', { text: `Row ${n}: KES ${n * 100}` }))
                  .join(''),
              ),
            ].join('');
      return `<?xml version="1.0" encoding="UTF-8"?><hierarchy index="0" rotation="0" width="1080" height="1920">${node('android.widget.FrameLayout', { bounds: '[0,0][1080,1920]' }, node('android.widget.LinearLayout', { bounds: '[0,0][1080,1920]' }, body))}</hierarchy>`;
    },
    type(s, el, text) {
      if (el['resource-id']?.endsWith(':id/agent')) s.agent = text;
      if (el['resource-id']?.endsWith(':id/pin')) s.pin = text;
    },
    tap(s, el) {
      if (el['resource-id']?.endsWith(':id/login')) {
        if (s.pin === '4321') s.screen = 'home';
        else s.problem = 'Wrong PIN. Try again.';
      }
    },
    swipe(s, finger) {
      if (s.screen !== 'home') return;
      if (finger === 'up') s.scrolled = Math.min(12, s.scrolled + 4);
      if (finger === 'down') s.scrolled = Math.max(0, s.scrolled - 4);
    },
    key(s, key) {
      if (key === 'back' && s.screen === 'home') s.screen = 'sign-in';
    },
  };
}

/** Runs the stand-in k6 (fake-k6.ts) instead of k6, for tests on machines without k6 (ADR 0063). */
export const fakeK6: K6Command = () => ({ command: process.execPath, args: [fileURLToPath(new URL('./fake-k6.js', import.meta.url))] });

/** True when the real k6 is on the PATH; tests that need it skip otherwise. CI installs it. */
export function k6Installed(): boolean {
  return spawnSync('k6', ['version'], { stdio: 'ignore' }).status === 0;
}
