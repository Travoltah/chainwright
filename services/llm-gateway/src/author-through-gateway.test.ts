/**
 * Build plan slice 3.2, done when: `cw author --gateway <url>` works against a test gateway with a scripted
 * provider. The CLI has no provider credentials; only the gateway token.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { main, type Io } from '@chainwright/cli';
import type { LlmClient, LlmRequest } from '@chainwright/llm';
import { createGateway } from './server.js';

const TOKEN = 'gateway-test-token-0123456789';

const FLOW = ['flow: Through the gateway', 'id: gw.author', 'steps:', '  - id: fetch', '    channel: api', '    intent: Read user 1 and check the request succeeded', ''].join('\n');

const step = (yaml: string) => JSON.stringify({ status: 'compiled', step_yaml: yaml, questions: [], notes: '', confidence: 0.9 });

function fakeIo(cwd: string, env: Record<string, string>): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env, cwd, color: false };
}

describe('cw author --gateway', () => {
  let dir: string;
  let server: Server;
  let url: string;
  const asked: LlmRequest[] = [];
  // First answer is not a valid step, so the Author sends the errors back for one correction.
  const answers = [step('request: 42'), step('request: { url: "${env.api}/users/1" }\nassert: { status: 200 }')];
  const provider: LlmClient = {
    provider: 'scripted',
    label: 'Scripted',
    model: 'scripted-model-1',
    complete: async (r) => {
      asked.push(r);
      const text = answers.shift() ?? step('');
      return { text, stop: 'end', provider: 'scripted', model: 'scripted-model-1', usage: { inputTokens: 1, outputTokens: 1 }, replay: { turn: asked.length } };
    },
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-gateway-author-'));
    server = createGateway({ token: TOKEN, routing: { clientFor: () => provider, describe: () => [] }, log: () => {} });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((ok) => server.close(() => ok()));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('compiles through the gateway with only the gateway token', async () => {
    await writeFile(join(dir, 'gw.flow.yaml'), FLOW);
    await writeFile(join(dir, 'env.yaml'), 'env:\n  api: http://127.0.0.1:1\n');
    const io = fakeIo(dir, { CW_GATEWAY_TOKEN: TOKEN });
    const code = await main(['author', 'gw.flow.yaml', '--env-file', 'env.yaml', '--gateway', url, '--write'], io);
    assert.equal(code, 0, [...io.lines, ...io.errors].join('\n'));

    const out = io.lines.join('\n');
    assert.match(out, /with the gateway at 127\.0\.0\.1:\d+/);
    assert.match(out, /✓ fetch \[API\] compiled .*after 2 attempts/);
    const saved = await readFile(join(dir, 'gw.flow.yaml'), 'utf8');
    assert.match(saved, /Chainwright Author \(scripted-model-1\)/, 'the comment names the model the gateway used');
    assert.match(saved, /url: \$\{env\.api\}\/users\/1/);

    assert.equal(asked.length, 2);
    assert.equal(asked[0]?.task, 'author');
    const retry = asked[1]?.messages ?? [];
    assert.equal(retry.length, 3);
    assert.deepEqual(retry[1], { role: 'assistant', content: step('request: 42'), replay: { turn: 1 } }, 'replay data makes the round trip through the gateway');
  });

  it('explains a wrong token and a missing gateway', async () => {
    await writeFile(join(dir, 'gw2.flow.yaml'), FLOW.replace('gw.author', 'gw.author2'));
    const wrong = fakeIo(dir, { CW_GATEWAY_TOKEN: 'not-the-token' });
    assert.equal(await main(['author', 'gw2.flow.yaml', '--gateway', url], wrong), 1);
    assert.match(wrong.lines.join('\n'), /rejected the gateway token\. Set CW_GATEWAY_TOKEN/);

    const down = fakeIo(dir, {});
    assert.equal(await main(['author', 'gw2.flow.yaml', '--gateway', 'http://127.0.0.1:1'], down), 1);
    assert.match(down.lines.join('\n'), /Could not reach the LLM gateway/);

    const mixed = fakeIo(dir, {});
    assert.equal(await main(['author', 'gw2.flow.yaml', '--gateway', url, '--model', 'claude-opus-5-5'], mixed), 2);
    assert.match(mixed.errors.join('\n'), /leave out the provider, model and base URL/);
  });
});
