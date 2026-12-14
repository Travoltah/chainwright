#!/usr/bin/env node
/**
 * Runs every ```bash block of docs/guides/api.md, in order, as one Bash script against a running API
 * (build plan slice 1.10). Blocks right after a `<!-- not checked -->` line are skipped. Every curl call must
 * succeed (HTTP errors fail the check), except where the guide shows an error on purpose.
 *
 *   docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d --build --wait postgres api
 *   npm run check:api-guide
 *
 * Needs bash, curl and jq. `--print` prints the script instead of running it. Run it from the repository root; it reads deploy/compose/.env for the bootstrap token.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const GUIDE = 'docs/guides/api.md';
const lines = readFileSync(GUIDE, 'utf8').split(/\r?\n/);

const blocks = [];
for (let i = 0; i < lines.length; i++) {
  if (lines[i] !== '```bash') continue;
  const skipped = lines[i - 1]?.trim() === '<!-- not checked -->';
  const body = [];
  for (i++; i < lines.length && lines[i] !== '```'; i++) body.push(lines[i]);
  if (!skipped) blocks.push(body.join('\n'));
}
if (blocks.length === 0) {
  console.error(`No bash blocks found in ${GUIDE}.`);
  process.exit(1);
}

// Requests whose error answer the guide shows on purpose are allowed to fail; everything else must succeed.
const expectedErrors = ['environments/broken', '"environment": "prod"'];

const script = `
set -euo pipefail
curl() {
  case "$*" in
    ${expectedErrors.map((e) => `*'${e}'*`).join('|')}) command curl "$@" ;;
    *) command curl --fail-with-body "$@" ;;
  esac
}
# Wait for the API to be healthy (up to 60 seconds).
for i in $(seq 1 60); do
  if command curl -fs http://127.0.0.1:3000/health >/dev/null; then break; fi
  if [ "$i" = 60 ]; then echo "The API at 127.0.0.1:3000 is not healthy. Start it first (see ${GUIDE})." >&2; exit 1; fi
  sleep 1
done
${blocks.map((b, n) => `echo; echo "--- block ${n + 1} of ${blocks.length} ---"\n${b}`).join('\n')}

echo; echo "--- checks ---"
test "$(command curl -fs $API/v1/runs/$RUN -H "$AUTH" | jq -r .status)" = passed || { echo "The last run did not pass" >&2; exit 1; }
test "$(command curl -fs $API/v1/runs/$RUN/events -H "$AUTH" | grep -c '^event: run:finished')" = 1 || { echo "No run:finished event" >&2; exit 1; }
# The cancelled run (section 9) ends cancelled, or passed if it finished before the cancellation arrived.
for i in $(seq 1 60); do
  STOP_STATUS=$(command curl -fs $API/v1/runs/$STOP -H "$AUTH" | jq -r .status)
  case "$STOP_STATUS" in cancelled|passed) break ;; esac
  sleep 1
done
case "$STOP_STATUS" in cancelled|passed) ;; *) echo "The cancelled run ended $STOP_STATUS" >&2; exit 1 ;; esac
# The schedule's triggered run (section 10) is stored by the orchestrator and passes.
for i in $(seq 1 90); do
  SCHEDULED=$(command curl -fs $API/v1/projects/walkthrough/schedules/weekday-smoke -H "$AUTH" | jq -r '.lastRun.status // "none"')
  case "$SCHEDULED" in passed|failed|error|cancelled|incomplete) break ;; esac
  sleep 1
done
test "$SCHEDULED" = passed || { echo "The scheduled run ended $SCHEDULED" >&2; exit 1; }
echo "All ${blocks.length} blocks of ${GUIDE} worked."
`;

if (process.argv.includes('--print')) {
  console.log(script);
  process.exit(0);
}
const result = spawnSync('bash', ['-c', script], { stdio: 'inherit' });
process.exit(result.status ?? 1);
