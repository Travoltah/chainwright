import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { ClickHouse, ClickHouseError } from './clickhouse.js';

describe('ClickHouse over HTTP', () => {
  let server: Server;
  let port: number;
  let seen: { req: IncomingMessage; body: string }[] = [];
  let answer: { status: number; body: string } = { status: 200, body: '' };

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => {
        seen.push({ req, body });
        res.writeHead(answer.status, { 'content-type': 'text/plain' });
        res.end(answer.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise((r) => server.close(r)));

  const client = (): ClickHouse => new ClickHouse({ host: '127.0.0.1', port, user: 'cw', password: 'test-only-password', database: 'results', tls: false });

  it('sends the password in a header, never in the address, and inserts rows as JSONEachRow', async () => {
    seen = [];
    answer = { status: 200, body: '' };
    await client().insert('steps', [{ run_id: 'r1', position: 1 }, { run_id: 'r1', position: 2 }]);
    await client().insert('steps', []);
    assert.equal(seen.length, 1, 'no request for no rows');
    const [{ req, body }] = seen as [{ req: IncomingMessage; body: string }];
    assert.equal(req.headers['x-clickhouse-user'], 'cw');
    assert.equal(req.headers['x-clickhouse-key'], 'test-only-password');
    assert.doesNotMatch(req.url ?? '', /test-only-password/);
    const url = new URL(req.url ?? '', 'http://x');
    assert.equal(url.searchParams.get('database'), 'results');
    assert.equal(url.searchParams.get('query'), 'INSERT INTO steps FORMAT JSONEachRow');
    assert.equal(body, '{"run_id":"r1","position":1}\n{"run_id":"r1","position":2}\n');
  });

  it('reads query rows', async () => {
    answer = { status: 200, body: '{"n":1}\n{"n":2}\n' };
    assert.deepEqual(await client().query('SELECT n FROM t'), [{ n: 1 }, { n: 2 }]);
  });

  it('tells refused rows from a ClickHouse that is down or set up wrong', async () => {
    const failure = async (): Promise<ClickHouseError> => {
      try {
        await client().command('SELECT 1');
      } catch (err) {
        assert.ok(err instanceof ClickHouseError);
        return err;
      }
      return assert.fail('expected an error');
    };
    answer = { status: 400, body: 'Code: 27. DB::Exception: Cannot parse input. (CANNOT_PARSE_INPUT_ASSERTION_FAILED)\nmore' };
    const refused = await failure();
    assert.equal(refused.refused, true);
    assert.match(refused.message, /answered 400: Code: 27\. DB::Exception: Cannot parse input/);
    assert.doesNotMatch(refused.message, /more|test-only-password/);

    answer = { status: 516, body: 'Code: 516. DB::Exception: cw: Authentication failed. (AUTHENTICATION_FAILED)' };
    const auth = await failure();
    assert.equal(auth.refused, false, 'a wrong password is retried, not counted against the run');
    assert.match(auth.message, /Check CW_CLICKHOUSE_USER and CW_CLICKHOUSE_PASSWORD/);

    answer = { status: 503, body: 'starting' };
    assert.equal((await failure()).refused, false);

    const closed = new ClickHouse({ host: '127.0.0.1', port: 1, user: 'cw', password: 'test-only-password', database: 'results', tls: false });
    const unreachable = await closed.command('SELECT 1').then(
      () => assert.fail('expected an error'),
      (err: unknown) => err as ClickHouseError,
    );
    assert.equal(unreachable.status, undefined);
    assert.equal(unreachable.refused, false);
    assert.match(unreachable.message, /^ClickHouse at cw@127\.0\.0\.1:1\/results could not be reached: /);
  });
});
