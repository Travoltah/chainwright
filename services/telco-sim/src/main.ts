/**
 * Starts Telco Sim. Settings come from environment variables:
 *
 * - `TELCO_SIM_TOKEN` (required): the bearer token for the HTTP API and the inbox page.
 * - `TELCO_SIM_SMPP_PASSWORD` (required, at most 8 characters, as SMPP 3.4 allows): the password SMPP binds give.
 * - `TELCO_SIM_SMPP_SYSTEM_ID` (`esme`): the system id SMPP binds give.
 * - `TELCO_SIM_HOST` (127.0.0.1), `TELCO_SIM_HTTP_PORT` (8072), `TELCO_SIM_SMPP_PORT` (2775).
 * - `TELCO_SIM_MAX_MESSAGES` (10000): how many messages the inbox keeps.
 *
 * The token and password can also come from files, with `_FILE` names (`TELCO_SIM_TOKEN_FILE`).
 */
import { required as need, setting } from './settings.js';
import { TelcoSim } from './telco-sim.js';

const required = (name: string): string => need(name, 'Telco Sim', 'services/telco-sim/src/main.ts');

function port(name: string, fallback: number): number {
  const text = process.env[name];
  const n = text === undefined || text === '' ? fallback : Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error(`${name} must be a port number from 0 to 65535.`);
    process.exit(1);
  }
  return n;
}

const password = required('TELCO_SIM_SMPP_PASSWORD');
if (password.length > 8) {
  console.error('TELCO_SIM_SMPP_PASSWORD is longer than 8 characters, which SMPP 3.4 does not allow. Choose a shorter one.');
  process.exit(1);
}
const systemId = setting('TELCO_SIM_SMPP_SYSTEM_ID') || 'esme';
if (systemId.length > 15) {
  console.error('TELCO_SIM_SMPP_SYSTEM_ID is longer than 15 characters, which SMPP 3.4 does not allow.');
  process.exit(1);
}
const maxMessages = Number(process.env.TELCO_SIM_MAX_MESSAGES ?? 10_000);
if (!Number.isInteger(maxMessages) || maxMessages < 1) {
  console.error('TELCO_SIM_MAX_MESSAGES must be a whole number of 1 or more.');
  process.exit(1);
}

const sim = new TelcoSim({ token: required('TELCO_SIM_TOKEN'), smpp: { systemId, password }, maxMessages });
const host = process.env.TELCO_SIM_HOST ?? '127.0.0.1';
const ports = await sim.listen({ host, httpPort: port('TELCO_SIM_HTTP_PORT', 8072), smppPort: port('TELCO_SIM_SMPP_PORT', 2775) });
console.log(`Telco Sim listening: SMPP on ${host}:${ports.smppPort} (system id ${systemId}), HTTP and inbox on http://${host}:${ports.httpPort}`);

const stop = (): void => {
  void sim.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
