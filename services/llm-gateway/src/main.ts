/** The LLM gateway process: `node dist/main.js` (ADR 0021). */
import { readFile } from 'node:fs/promises';
import { buildRouting, credentialWarnings, GatewayConfigError, loadConfig, parseGatewayFile } from './config.js';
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
  const { routes, redaction } = parseGatewayFile(text, config.configFile ?? 'the gateway file');
  const routing = buildRouting(routes, process.env);
  for (const w of credentialWarnings(routes, process.env)) console.warn(w);

  const redactor = createRedactor(redactionKey(config.token), redaction);
  const server = createGateway({ token: config.token, routing, redactor });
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
