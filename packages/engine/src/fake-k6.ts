/**
 * A stand-in for k6 in tests where k6 is not installed (ADR 0063): `node fake-k6.js run ... --out json=<file> <script>`.
 * It reads the users, duration and expected statuses from the generated script, sends the request from CW_REQUEST
 * for at most 2 seconds, and writes http_req_duration and http_req_failed points as k6's JSON output does. It checks
 * the plumbing, not k6: the real k6 is tested in CI.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const out = args[args.indexOf('--out') + 1]?.replace(/^json=/, '');
const scriptFile = args[args.length - 1];
if (args[0] !== 'run' || !out || !scriptFile) {
  process.stderr.write('usage: fake-k6 run --out json=<file> <script>\n');
  process.exit(2);
}
if (process.env['FAKE_K6_EXIT']) {
  process.stderr.write('fake k6: asked to fail\n');
  process.exit(Number(process.env['FAKE_K6_EXIT']));
}
const script = readFileSync(scriptFile, 'utf8');
const options = JSON.parse(/export const options = ([\s\S]*?\n\});/.exec(script)?.[1] ?? '{}') as {
  scenarios: { load: { vus?: number; stages?: { target: number }[]; duration?: string } };
};
const load = options.scenarios.load;
const users = Math.min(load.vus ?? load.stages?.[load.stages.length - 1]?.target ?? 1, 10);
const statuses = /expectedStatuses\(([^)]*)\)/.exec(script)?.[1] ?? '';
const good = (status: number): boolean => (statuses.includes('min') ? status > 0 && status < 400 : statuses.split(',').map(Number).includes(status));
const request = JSON.parse(process.env['CW_REQUEST'] ?? '{}') as { method: string; url: string; headers: Record<string, string>; body: string | null };

writeFileSync(out, '{"type":"Metric","data":{"name":"http_req_duration","type":"trend"},"metric":"http_req_duration"}\n');
const until = Date.now() + 2_000;
const point = (metric: string, value: number): string => `${JSON.stringify({ type: 'Point', metric, data: { time: new Date().toISOString(), value, tags: {} } })}\n`;
await Promise.all(
  Array.from({ length: users }, async () => {
    while (Date.now() < until) {
      const started = performance.now();
      let status = 0;
      try {
        const res = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body ?? undefined });
        await res.arrayBuffer();
        status = res.status;
      } catch {
        status = 0;
      }
      appendFileSync(out, point('http_req_duration', performance.now() - started) + point('http_req_failed', good(status) ? 0 : 1) + point('http_reqs', 1));
    }
  }),
);
process.stdout.write(`fake k6: ${users} users\n`);
