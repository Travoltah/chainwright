/**
 * A stand-in for a Microsoft Teams workflow webhook in tests (no network, no tenant): one webhook address that takes
 * a message with an Adaptive Card, checks its shape as Teams does, keeps it in memory and can be told to fail.
 * Exported as `@chainwright/teams/testing`; not used by the services.
 */
import { createServer } from 'node:http';

export interface FakeTeamsCard {
  /** The card's `body` and `actions`. */
  body: unknown[];
  actions: { type: string; title?: string; url?: string }[];
}

export interface FakeTeams {
  /** The address of the stand-in, http://127.0.0.1:<port>. */
  url: string;
  /** A working workflow webhook (with a signature in the query, as Teams gives them). */
  webhookUrl: string;
  /** Every request, as "METHOD /path". */
  calls: string[];
  cards(): FakeTeamsCard[];
  /** The next `count` posts answer this HTTP status (for example 503), then work again. */
  failPosts(status: number, count?: number): void;
  close(): Promise<void>;
}

/** The text of a card's body (text blocks and facts), joined by lines, for assertions. */
export function cardText(card: FakeTeamsCard): string {
  const out: string[] = [];
  for (const b of card.body as { type?: string; text?: string; facts?: { title: string; value: string }[] }[]) {
    if (b.type === 'TextBlock' && typeof b.text === 'string') out.push(b.text);
    if (b.type === 'FactSet') for (const f of b.facts ?? []) out.push(`${f.title}: ${f.value}`);
  }
  return out.join('\n');
}

export async function startFakeTeams(): Promise<FakeTeams> {
  const cards: FakeTeamsCard[] = [];
  const calls: string[] = [];
  let failing: { status: number; count: number } | undefined;
  const hookPath = '/workflows/stand-in/triggers/manual/paths/invoke';
  const sig = 'stand-in-signature';

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      calls.push(`${req.method} ${url.pathname}`);
      const reply = (status: number, body: object = {}) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'POST' || url.pathname !== hookPath) return reply(404, { error: { code: 'WorkflowNotFound', message: 'The workflow could not be found.' } });
      if (url.searchParams.get('sig') !== sig) return reply(401, { error: { code: 'DirectApiAuthorizationRequired', message: 'The request must be authenticated.' } });
      if (failing && failing.count > 0) {
        failing.count -= 1;
        return reply(failing.status, { error: { code: 'ServiceUnavailable', message: 'Try again later.' } });
      }
      let input: { type?: string; attachments?: { contentType?: string; content?: { type?: string; version?: string; body?: unknown[]; actions?: FakeTeamsCard['actions'] } }[] };
      try {
        input = JSON.parse(raw || '{}') as typeof input;
      } catch {
        return reply(400, { error: { code: 'InvalidRequestContent', message: 'The request content is not valid JSON.' } });
      }
      const card = input.attachments?.[0];
      if (input.type !== 'message' || card?.contentType !== 'application/vnd.microsoft.card.adaptive' || card.content?.type !== 'AdaptiveCard' || !Array.isArray(card.content.body)) {
        return reply(400, { error: { code: 'InvalidRequestContent', message: 'Send a message with one Adaptive Card attachment.' } });
      }
      cards.push({ body: card.content.body, actions: card.content.actions ?? [] });
      reply(202);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    webhookUrl: `${url}${hookPath}?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=${sig}`,
    calls,
    cards: () => cards.map((c) => ({ body: [...c.body], actions: [...c.actions] })),
    failPosts(status, count = 1) {
      failing = { status, count };
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
