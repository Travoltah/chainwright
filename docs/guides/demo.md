# The end-to-end demo

Chainwright tests business processes that cross channels. The demo shows that on a system you can run on your
laptop: **Demo Money**, a small mobile-money service with a cash-out API, a wallets database and an agent portal.
An agent cash-out flow checks all three, passes, then fails when you switch on a bug.

Demo Money is a system *to test*, not part of Chainwright ([ADR 0041](../adr/0041-demo-system-under-test.md)).
Its data is made up.

## What Demo Money has

| Part | Where | What it does |
|---|---|---|
| Cash-out API | `POST /api/cash-outs` | Pays out cash for a customer at an agent: `msisdn`, `agent`, `amount` (50 to 70,000) and the customer's `pin`. Answers `201` with `ref`, `state: COMPLETED`, `amount` and `fee` |
| Transactions API | `GET /api/transactions/<ref>` | One transaction: `state` (`COMPLETED` or `REVERSED`), `amount`, `fee`, customer, agent |
| Reversals | `POST /api/admin/reversals` | Gives back what a cash-out took (`{ "ref": ... }`); used by the flow's cleanup |
| Fault switch | `GET` / `PUT /api/admin/fault` | `none`, or `double-fee`: cash-outs take the fee twice but still report the normal fee |
| Reset | `POST /api/admin/reset` | Puts the wallets back to their starting balances and removes all transactions |
| Agent portal | `/portal/login` | An agent logs in with their agent number and the portal password, then opens **Transaction history** |
| Wallets database | `demo_money` on the stack's Postgres | Tables `wallets`, `agents` and `transactions`; flows read them through the read-only login `demo_money_reader` |

Every `/api/` call needs `Authorization: Bearer <token>`. The fee is 10 up to 1,000 and 25 above. The customers are
254700000001 (balance 5,000, PIN 1357), 254700000002 (2,500, PIN 2468) and 254700000003 (120, PIN 9753); the agent is
40211, Riverside Shop.

## 1. Start Demo Money

Demo Money runs in Docker Compose under the `demo` profile, next to the rest of the stack
([Docker Compose](../operations/docker-compose.md)). It reads its token and passwords from the same secrets folder
the flows use, so write each value once. Pick your own values; the folder is ignored by Git.

```bash
cd deploy/compose
printf '%s' 'choose-a-long-random-token'     > secrets/demo_money_token
printf '%s' 'choose-a-portal-password'       > secrets/demo_agent_password
printf '%s' 'choose-a-reader-password'       > secrets/demo_money_reader_password
printf '%s' '1357'                            > secrets/demo_pin
docker compose --env-file .env --profile demo up -d demo-money
curl http://127.0.0.1:8070/health
```

On first start it creates the `demo_money` database on the stack's Postgres, its tables, the made-up customers and
agent, and the read-only login `demo_money_reader`. Open <http://127.0.0.1:8070/portal/login> to see the portal.

## 2. Run the cash-out flow

The flow is [`examples/demo/flows/payments/cash-out.flow.yaml`](../../examples/demo/flows/payments/cash-out.flow.yaml):

1. **Before the test**: note the customer's wallet balance (database).
2. Withdraw 500 at agent 40211 and save the reference (API).
3. Check the transactions API shows it as completed (API).
4. Check the balance went down by the amount plus the fee: 500 + 10 (database).
5. Log in to the agent portal and check the transaction shows **Completed** (web).
6. **Afterwards**: reverse the withdrawal, so every run starts from the same balance (API).

It is the cross-channel cash-out of [`examples/flows/payments/cash-out.flow.yaml`](../../examples/flows/payments/cash-out.flow.yaml)
without the USSD and SMS steps, which need channels that come later ([roadmap](../roadmap.md)). Run it from the
repository root, with the secrets as `CW_SECRET_*` variables:

```bash
export CW_SECRET_DEMO_MONEY_TOKEN=$(cat deploy/compose/secrets/demo_money_token)
export CW_SECRET_DEMO_AGENT_PASSWORD=$(cat deploy/compose/secrets/demo_agent_password)
export CW_SECRET_DEMO_PIN=$(cat deploy/compose/secrets/demo_pin)
export CW_SECRET_DEMO_MONEY_READER_PASSWORD=$(cat deploy/compose/secrets/demo_money_reader_password)
node apps/cli/dist/bin.js run examples/demo/flows/payments/cash-out.flow.yaml --env-file examples/demo/env/local.yaml
```

If you moved Chainwright's Postgres with `POSTGRES_PORT` in `deploy/compose/.env`, change `port` in
`examples/demo/env/local.yaml` to match. The web step needs Playwright's Chromium
(`npx playwright-core install chromium chromium-headless-shell`).

```text
✓ (setup) before [Database] Note the customer's wallet balance 37 ms
✓ cash_out [API] Withdraw 500 at agent 40211 86 ms
✓ verify_api [API] Check the transactions API shows the withdrawal as completed 10 ms
✓ verify_db [Database] Check the wallet balance went down by the amount plus the fee 7 ms
✓ portal [Web] Check the agent portal lists the withdrawal as completed 942 ms
✓ (teardown) reverse [API] Reverse the withdrawal to clean up 9 ms

Run passed: 6 passed, 0 failed, 0 not compiled, 0 skipped in 1.1 s
```

## 3. Switch on the bug

The `double-fee` fault takes the fee twice from the wallet while the API still reports a fee of 10. The API checks
pass, and only the database check sees the difference:

```bash
curl -X PUT http://127.0.0.1:8070/api/admin/fault \
  -H "Authorization: Bearer $CW_SECRET_DEMO_MONEY_TOKEN" -H 'content-type: application/json' -d '{"fault":"double-fee"}'
node apps/cli/dist/bin.js run examples/demo/flows/payments/cash-out.flow.yaml --env-file examples/demo/env/local.yaml
```

```text
✗ verify_db [Database] Check the wallet balance went down by the amount plus the fee 9 ms
    rows[0].balance: expected to be 4490, got 4480
- portal [Web] Check the agent portal lists the withdrawal as completed
    Skipped because an earlier step did not pass
✓ (teardown) reverse [API] Reverse the withdrawal to clean up 17 ms

Run failed: 4 passed, 1 failed, 0 not compiled, 1 skipped in 0.3 s
```

The cleanup still runs and gives back everything that was taken. Switch the fault off with `{"fault":"none"}`, or
start Demo Money with `DEMO_MONEY_FAULT=double-fee` in `deploy/compose/.env`. `POST /api/admin/reset` puts the
wallets back if a run was stopped before its cleanup.

## Running Demo Money without Docker

After `npm run build`, without a database (data in memory, so the flow's database steps cannot run):

```bash
DEMO_MONEY_API_TOKEN=... DEMO_MONEY_AGENT_PASSWORD=... node services/demo-money/dist/main.js
```

Settings are listed at the top of `services/demo-money/src/main.ts`: the Postgres server (`DEMO_MONEY_DB_HOST`,
`DEMO_MONEY_DB_PORT`, `DEMO_MONEY_DB_USER`, `DEMO_MONEY_DB_PASSWORD`, `DEMO_MONEY_DB_NAME`), the reader password
(`DEMO_MONEY_READER_PASSWORD`), the address (`DEMO_MONEY_HOST`, `DEMO_MONEY_PORT`) and `DEMO_MONEY_FAULT`. The token
and passwords can come from files with `_FILE` names.
