/** The LLM gateway process: `node dist/main.js` (ADR 0021). */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAuditLog, type AuditLog } from './audit.js';
import { createBudgets, fileUsage, memoryUsage } from './budgets.js';
import { createCache } from './cache.js';
import { buildRouting, credentialWarnings, GatewayConfigError, loadConfig, parseGatewayFile, resolveProjectTokens } from './config.js';
import { createRedactor, redactionKey } from './redaction/redactor.js';
import { createGateway } from './server.js';

try {
  const config = loadConfig(process.env);
  let text: string | undefined;
  if (config.configFile !== undefined) {
    text = await readFile(config.configFile, 'utf8').catch(() => {
      throw new GatewayConfigError([`CW_GATEWAY_CONFIG is "${config.configFile}", but that file cannot be read. Check the path, or unset it to send every task to Claude.`]);
    });
  }
  const { routes, redaction, budget, projectTokens, audit: auditSettings, cache: cacheSettings } = parseGatewayFile(text, config.configFile ?? 'the gateway file');
  const routing = buildRouting(routes, process.env);
  for (const w of credentialWarnings(routes, process.env)) console.warn(w);

  const redactor = createRedactor(redactionKey(config.token), redaction);
  const tokens = resolveProjectTokens(projectTokens, process.env, config.token);

  if (auditSettings.enabled === true && config.dataDir === undefined) {
    throw new GatewayConfigError(['audit.enabled is true, but CW_GATEWAY_DATA_DIR is not set. Set it to a directory the gateway can write to.']);
  }
  const hasBudgets = budget.default !== undefined || Object.keys(budget.projects ?? {}).length > 0;
  let usage = memoryUsage();
  let audit: AuditLog | undefined;
  try {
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
    ...(budgets ? { budgets } : {}),
    ...(audit ? { audit } : {}),
    ...(cache ? { cache } : {}),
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
