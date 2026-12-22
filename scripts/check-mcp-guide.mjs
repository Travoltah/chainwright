#!/usr/bin/env node
/**
 * Checks the MCP guide's client configurations (build plan 10.4). Every ```json block of docs/guides/mcp.md with
 * "mcpServers" is read as Claude Code reads .mcp.json (with ${VAR} and ${VAR:-default} from the environment), then
 * each server in it is started or reached as written and must answer: list_projects, list_flows, the flow-format
 * resource, and a run of public-api-smoke in the Examples project's public environment.
 *
 *   docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d --build --wait postgres temporal orchestrator api mcp
 *   npm run build
 *   npm run check:mcp-guide
 *
 * Run it from the repository root. It creates a Runner token limited to the Examples project with the bootstrap
 * token from deploy/compose/.env, and gives it to the configurations as CW_TOKEN.
 */
import { readFileSync } from 'node:fs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const GUIDE = 'docs/guides/mcp.md';
const API = 'http://127.0.0.1:3000';

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** Reads one value from deploy/compose/.env without printing it. */
function composeEnv(name) {
  const line = readFileSync('deploy/compose/.env', 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim() || undefined;
}

/** ${VAR} and ${VAR:-default}, as Claude Code expands them in .mcp.json. */
function expand(value, env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => {
      const v = env[name] ?? fallback;
      if (v === undefined) fail(`${GUIDE} uses \${${name}}, which is not set.`);
      return v;
    });
  }
  if (Array.isArray(value)) return value.map((v) => expand(v, env));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, env)]));
  return value;
}

async function waitFor(url, what) {
  for (let i = 0; i < 90; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail(`${what} at ${url} is not healthy. Start it first (see ${GUIDE}).`);
}

function transportFor(name, server) {
  if (server.type === 'http' || server.url) {
    return new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } });
  }
  if (!server.command) fail(`Server "${name}" in ${GUIDE} has neither a command nor a url.`);
  return new StdioClientTransport({ command: server.command === 'node' ? process.execPath : server.command, args: server.args ?? [], env: { ...process.env, ...(server.env ?? {}) }, stderr: 'inherit' });
}

async function check(label, server) {
  const client = new Client({ name: 'check-mcp-guide', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(transportFor(label, server));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) fail(`${label}: ${name} failed: ${r.content?.[0]?.text ?? JSON.stringify(r)}`);
    return r.structuredContent;
  };
  const projects = await call('list_projects', {});
  if (!projects.projects.some((p) => p.slug === 'examples')) fail(`${label}: list_projects does not show the Examples project.`);
  const flows = await call('list_flows', { project: 'examples' });
  if (!flows.flows.some((f) => f.file === 'public-api-smoke.flow.yaml')) fail(`${label}: list_flows does not show public-api-smoke.flow.yaml.`);
  const reference = await client.readResource({ uri: 'chainwright://reference/flow-format' });
  if (!reference.contents[0]?.text?.startsWith('# Flow format reference')) fail(`${label}: the flow-format resource is missing.`);
  const run = await call('start_run', { project: 'examples', paths: ['public-api-smoke.flow.yaml'], environment: 'public', waitSeconds: 120 });
  if (run.status !== 'passed' || run.trigger !== 'mcp') fail(`${label}: run ${run.runId} ended ${run.status} (trigger ${run.trigger}); expected passed (trigger mcp).`);
  await client.close();
  console.log(`${label}: ${projects.projects.length} project(s), ${flows.flows.length} flow(s), run ${run.runId} passed.`);
}

const lines = readFileSync(GUIDE, 'utf8').split(/\r?\n/);
const configs = [];
for (let i = 0; i < lines.length; i++) {
  if (lines[i] !== '```json') continue;
  const start = i + 1;
  const body = [];
  for (i++; i < lines.length && lines[i] !== '```'; i++) body.push(lines[i]);
  const text = body.join('\n');
  if (text.includes('"mcpServers"')) configs.push({ line: start, json: JSON.parse(text) });
}
if (configs.length < 2) fail(`Expected the stdio and HTTP configurations in ${GUIDE}, found ${configs.length}.`);

await waitFor(`${API}/health`, 'The API');
await waitFor('http://127.0.0.1:8073/health', 'The MCP server');
const bootstrap = process.env.CW_BOOTSTRAP_TOKEN ?? composeEnv('CW_BOOTSTRAP_TOKEN');
if (!bootstrap) fail('No CW_BOOTSTRAP_TOKEN in the environment or deploy/compose/.env, so no token can be created.');
const created = await fetch(`${API}/v1/tokens`, {
  method: 'POST',
  headers: { authorization: `Bearer ${bootstrap}`, 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'check-mcp-guide', role: 'runner', project: 'examples', expiresInDays: 1 }),
});
if (!created.ok) fail(`Could not create a token: ${created.status} ${await created.text()}`);
const env = { ...process.env, CW_TOKEN: (await created.json()).token };

for (const { line, json } of configs) {
  for (const [name, server] of Object.entries(json.mcpServers)) await check(`${GUIDE}:${line} "${name}" (${server.type ?? 'stdio'})`, expand(server, env));
}
console.log(`All ${configs.length} MCP configurations in ${GUIDE} worked.`);
