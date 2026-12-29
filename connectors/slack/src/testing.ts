/**
 * A stand-in for Slack in tests (no network, no workspace): incoming webhooks under /services/… and the Web API's
 * chat.postMessage under /api/, kept in memory. It checks the bot token and the channel, and can be told to fail.
 * Exported as `@chainwright/slack/testing`; not used by the services.
 */
import { createServer } from 'node:http';

export interface FakeSlackMessage {
  /** `webhook`, or `token` for chat.postMessage. */
  via: 'webhook' | 'token';
  /** The channel: the webhook's own, or the one chat.postMessage named. */
  channel: string;
  text: string;
  blocks: unknown[];
}

export interface FakeSlack {
  /** The address of the stand-in, http://127.0.0.1:<port>. */
  url: string;
  /** A working incoming webhook, which posts to #alerts. */
  webhookUrl: string;
  /** The Web API address, for CW_SLACK_API_URL. */
  apiUrl: string;
  /** The bot token chat.postMessage accepts; the bot is in #alerts and #payments. */
  token: string;
  /** Every request, as "METHOD /path". */
  calls: string[];
  messages(): FakeSlackMessage[];
  /** The next `count` posts answer this HTTP status (for example 503), then work again. */
  failPosts(status: number, count?: number): void;
  close(): Promise<void>;
}

/** The text of a message's blocks, joined, for assertions. */
export function blocksText(blocks: unknown[]): string {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o['text'] === 'string') out.push(o['text']);
      if (typeof o['url'] === 'string') out.push(o['url']);
      for (const [k, x] of Object.entries(o)) if (k !== 'text' || typeof x !== 'string') walk(x);
    }
  };
  walk(blocks);
  return out.join('\n');
}

export async function startFakeSlack(options: { token?: string; channels?: string[] } = {}): Promise<FakeSlack> {
  const token = options.token ?? 'bot-token-for-the-slack-stand-in';
  const channels = options.channels ?? ['#alerts', '#payments'];
  const messages: FakeSlackMessage[] = [];
  const calls: string[] = [];
  let failing: { status: number; count: number } | undefined;
  const hookPath = '/services/T000TEST/B000TEST/stand-in-webhook';

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      calls.push(`${req.method} ${path}`);
      const reply = (status: number, body: string | object) => {
        res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (req.method !== 'POST') return reply(404, 'not_found');
      if (failing && failing.count > 0) {
        failing.count -= 1;
        return reply(failing.status, 'service_unavailable');
      }
      let input: { channel?: string; text?: string; blocks?: unknown[] };
      try {
        input = JSON.parse(raw || '{}') as typeof input;
      } catch {
        return reply(400, 'invalid_payload');
      }
      if (path.startsWith('/services/')) {
        if (path !== hookPath) return reply(404, 'no_service');
        if (!input.text && !input.blocks) return reply(400, 'no_text');
        messages.push({ via: 'webhook', channel: '#alerts', text: input.text ?? '', blocks: input.blocks ?? [] });
        return reply(200, 'ok');
      }
      if (path === '/api/chat.postMessage') {
        if (req.headers.authorization !== `Bearer ${token}`) return reply(200, { ok: false, error: 'invalid_auth' });
        const channel = input.channel ?? '';
        if (!channels.includes(channel)) return reply(200, { ok: false, error: channels.includes(`#${channel}`) ? 'not_in_channel' : 'channel_not_found' });
        if (!input.text && !input.blocks) return reply(200, { ok: false, error: 'no_text' });
        messages.push({ via: 'token', channel, text: input.text ?? '', blocks: input.blocks ?? [] });
        return reply(200, { ok: true, channel: 'C000TEST', ts: `1700000000.${String(messages.length).padStart(6, '0')}` });
      }
      reply(404, 'not_found');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    webhookUrl: `${url}${hookPath}`,
    apiUrl: `${url}/api`,
    token,
    calls,
    messages: () => messages.map((m) => ({ ...m })),
    failPosts(status, count = 1) {
      failing = { status, count };
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
