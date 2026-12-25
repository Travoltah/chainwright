/** The LLM gateway process: `node dist/main.js` (ADR 0021). */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAuditLog, type AuditLog } from './audit.js';
import { createBudgets, fileUsage, memoryUsage } from './budgets.js';
import { createCache } from './cache.js';
import { GatewayConfigError, loadConfig, parseGatewayFile, resolveProjectTokens, ROUTE_NAMES, type RouteName } from './config.js';
import { fileLedger, memoryLedger, type Ledger } from './ledger.js';
import { buildRouting, credentialWarnings, readySummary } from './models.js';
import { createRedactor, redactionKey } from './redaction/redactor.js';
import { createGateway } from './server.js';
import { LlmError, OpenAiCompatibleEmbedder } from '@chainwright/llm';

try {
  const config = loadConfig(process.env);
  let text: string | undefined;
  if (config.configFile !== undefined) {
    text = await readFile(config.configFile, 'utf8').catch(() => {
      throw new GatewayConfigError([`CW_GATEWAY_CONFIG is "${config.configFile}", but that file cannot be read. Check the path, or unset it to send every task to Claude.`]);
    });
  }
  const { models, routes, redaction, budget, projectTokens, audit: auditSettings, cache: cacheSettings, embed } = parseGatewayFile(
    text,
    config.configFile ?? 'the gateway file',
  );

  // Model choices made on the dashboard are saved next to the usage data and win over the file.
  const choicesFile = config.dataDir !== undefined ? join(config.dataDir, 'routes.json') : undefined;
  let selected: Partial<Record<RouteName, string | null>> = {};
  if (choicesFile !== undefined) {
    try {
      const saved: unknown = JSON.parse(await readFile(choicesFile, 'utf8'));
      if (saved && typeof saved === 'object') {
        selected = Object.fromEntries(
          Object.entries(saved).filter(([k, v]) => (ROUTE_NAMES as readonly string[]).includes(k) && (v === null || typeof v === 'string')),
        ) as Partial<Record<RouteName, string | null>>;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Ignoring saved model choices in ${choicesFile}: ${(e as Error).message}`);
    }
  }
  const saveChoices = (choices: Record<RouteName, string | null>): void => {
    if (choicesFile === undefined) return;
    const tmp = `${choicesFile}.tmp`;
    void mkdir(config.dataDir as string, { recursive: true })
      .then(() => writeFile(tmp, JSON.stringify(choices, null, 1)))
      .then(() => rename(tmp, choicesFile))
      .catch((e: Error) => console.error(`Could not save the model choices in ${choicesFile}: ${e.message}`));
  };
  const routing = buildRouting(routes, process.env, { models, selected, onChange: saveChoices });
  for (const w of [...routing.warnings, ...credentialWarnings(routing)]) console.warn(w);

  // The embedding model for similarity (ADR 0048), when the file has an embed: section.
  let embedder: OpenAiCompatibleEmbedder | undefined;
  if (embed) {
    const key = embed.apiKeyEnv !== undefined ? process.env[embed.apiKeyEnv]?.trim() : undefined;
    if (embed.apiKeyEnv !== undefined && !key) {
      throw new GatewayConfigError([`embed.apiKeyEnv: ${embed.apiKeyEnv} is not set. Set it to the embedding server's key, or remove apiKeyEnv if it needs none.`]);
    }
    try {
      embedder = new OpenAiCompatibleEmbedder({ baseUrl: embed.baseUrl, model: embed.model, ...(key ? { apiKey: key, apiKeyName: embed.apiKeyEnv } : {}) });
    } catch (e) {
      throw new GatewayConfigError([`embed.baseUrl: ${e instanceof LlmError ? e.message : String(e)}`]);
    }
  }

  const redactor = createRedactor(redactionKey(config.token), redaction);
  const tokens = resolveProjectTokens(projectTokens, process.env, config.token);

  if (auditSettings.enabled === true && config.dataDir === undefined) {
    throw new GatewayConfigError(['audit.enabled is true, but CW_GATEWAY_DATA_DIR is not set. Set it to a directory the gateway can write to.']);
  }
  const hasBudgets = budget.default !== undefined || Object.keys(budget.projects ?? {}).length > 0;
  let usage = memoryUsage();
  let audit: AuditLog | undefined;
  let ledger: Ledger = memoryLedger();
  try {
    if (config.dataDir !== undefined) ledger = await fileLedger(join(config.dataDir, 'ledger.json'));
    if (config.dataDir !== undefined && hasBudgets) usage = await fileUsage(join(config.dataDir, 'usage.json'));
    if (config.dataDir !== undefined && auditSettings.enabled !== false) audit = await createAuditLog(join(config.dataDir, 'audit'), auditSettings);
  } catch (e) {
    throw new GatewayConfigError([`CW_GATEWAY_DATA_DIR is "${config.dataDir}", but it cannot be used: ${(e as Error).message}`]);
  }
  const budgets = hasBudgets ? createBudgets({ ...budget, file: config.configFile ?? 'the gateway file' }, usage) : undefined;
  const cache = cacheSettings.enabled === true ? createCache(cacheSettings) : undefined;
  if (audit) {
    const prune = (): void => void audit?.prune().catch((e: Error) => console.error(`Could not delete old audit files: ${e.message}`));
    prune();
    setInterval(prune, 86_400_000).unref();
  }

  const server = createGateway({
    token: config.token,
    routing,
    redactor,
    projectTokens: tokens,
    ledger,
    ...(budgets ? { budgets } : {}),
    ...(audit ? { audit } : {}),
    ...(cache ? { cache } : {}),
    ...(embedder ? { embed: { client: embedder, ...(embed?.price ? { price: embed.price } : {}) } } : {}),
  });
  server.requestTimeout = 0; // model calls can take minutes; providers time out themselves
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  }).catch((e: NodeJS.ErrnoException) => {
    throw new GatewayConfigError([
      e.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set CW_GATEWAY_PORT to a free port.` : `Cannot listen on ${config.host}:${config.port}: ${e.message}`,
    ]);
  });
  console.log(`Chainwright LLM gateway listening on ${config.host}:${config.port}. Routes:`);
  for (const line of routing.describe()) console.log(`  ${line}`);
  console.log(readySummary(routing));
  console.log(
    embedder
      ? `Embeddings (POST /v1/embed): ${embed?.label ?? embed?.model} at ${embedder.label.replace('The embedding server at ', '')}`
      : 'Embeddings: off (add an embed: section to the gateway file to let healing compare elements by meaning).',
  );
  const allowed = redaction.allow?.length ? ` (${redaction.allow.length} allowed value(s))` : '';
  console.log(
    redactor.kinds.length > 0
      ? `Redacting before every call: ${redactor.kinds.join(', ')}${allowed}`
      : 'Redaction is off (redaction.enabled: false), so personal data in requests reaches the provider.',
  );
  if (budgets) {
    console.log(`Token budgets${config.dataDir === undefined ? ' (kept in memory: set CW_GATEWAY_DATA_DIR so usage survives a restart)' : ''}:`);
    for (const line of budgets.describe()) console.log(`  ${line}`);
  }
  if (tokens.size > 0) console.log(`Project tokens: ${[...tokens.values()].join(', ')}`);
  console.log(
    audit
      ? `Audit log: ${audit.dir} (${audit.content ? 'redacted prompts and replies' : 'calls only, no content'}, kept ${auditSettings.keepDays ?? 30} days)`
      : 'Audit log: off (set CW_GATEWAY_DATA_DIR to keep one).',
  );
  console.log(
    `Dashboard: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}/dashboard${config.dataDir === undefined ? ' (usage and model choices are kept in memory: set CW_GATEWAY_DATA_DIR to keep them)' : ''}`,
  );
  if (cache) console.log(`Response cache: on, ${cacheSettings.ttlSeconds ?? 3600} s, up to ${cacheSettings.maxEntries ?? 500} answers`);

  const stop = (): void => {
    console.log('Stopping: finishing calls in progress.');
    server.close(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (err) {
  if (err instanceof GatewayConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
