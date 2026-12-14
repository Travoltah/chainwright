/**
 * Starts Demo Jira, the end-to-end demo's local stand-in for Jira (see jira.ts). Settings:
 *
 * - `DEMO_JIRA_TOKEN` (required, or `DEMO_JIRA_TOKEN_FILE`): the API token Chainwright signs in with.
 * - `DEMO_JIRA_EMAIL` (default `chainwright@demo-money.example`): the account email Chainwright signs in with.
 * - `DEMO_JIRA_PROJECT` (default `DM`): the project key.
 * - `DEMO_JIRA_HOST` (127.0.0.1) and `DEMO_JIRA_PORT` (8071).
 */
import { DEMO_JIRA_EMAIL, DEMO_JIRA_PROJECT, DemoJira } from './jira.js';
import { required, setting } from './settings.js';

const jira = new DemoJira({
  email: setting('DEMO_JIRA_EMAIL') ?? DEMO_JIRA_EMAIL,
  token: required('DEMO_JIRA_TOKEN', 'Demo Jira', 'services/demo-money/src/jira-main.ts'),
  projectKey: process.env.DEMO_JIRA_PROJECT ?? DEMO_JIRA_PROJECT,
});
const host = process.env.DEMO_JIRA_HOST ?? '127.0.0.1';
const port = Number(process.env.DEMO_JIRA_PORT ?? 8071);
const server = jira.server().listen(port, host, () => {
  console.log(`Demo Jira listening on http://${host}:${port} (issues are kept in memory)`);
});

const stop = (): void => {
  server.close(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
