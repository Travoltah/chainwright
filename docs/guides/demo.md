# The end-to-end demo

Chainwright tests business processes that cross channels. The demo shows that on a system you can run on your
laptop: **Demo Money**, a small mobile-money service with a USSD menu, a cash-out API, a wallets database, receipt
SMS and an agent portal. An agent cash-out flow checks every one of those channels, passes, then fails when you
switch on a bug. Sections 1 to 3 run it with
the command line; [section 4](#4-the-demo-in-the-full-stack) runs it in the full stack, from the studio, and
[section 5](#5-the-failure-filed-in-jira) files the failure in Jira. [The whole loop](#the-whole-loop) sums it up.

Demo Money is a system *to test*, not part of Chainwright ([ADR 0041](../adr/0041-demo-system-under-test.md)).
Its data is made up.

## What Demo Money has

| Part | Where | What it does |
|---|---|---|
| Cash-out API | `POST /api/cash-outs` | Pays out cash for a customer at an agent: `msisdn`, `agent`, `amount` (50 to 70,000) and the customer's `pin`. Answers `201` with `ref`, `state: COMPLETED`, `amount` and `fee` |
| Transfer API | `POST /api/transfers` | Sends money to another wallet: `msisdn`, `to`, `amount` (10 to 70,000) and the sender's `pin`. Answers `201` with `ref`, `state: COMPLETED`, `amount`, `fee` and `to`; the money arrives in the other wallet at once |
| Airtime API | `POST /api/airtime` | Buys airtime: `msisdn`, `amount` (10 to 10,000), `pin`, and `phone` when it is for another number (any `2547XXXXXXXX`). Answers `201` with `ref`, `state: COMPLETED`, `amount`, `fee: 0` and `phone` |
| Transactions API | `GET /api/transactions/<ref>` | One transaction: `kind` (`CASH_OUT`, `TRANSFER` or `AIRTIME`), `state` (`COMPLETED` or `REVERSED`), `amount`, `fee`, the customer (`msisdn`), the `agent` for a cash-out, and the `counterparty`: the wallet sent to, or the number given airtime |
| Reversals | `POST /api/admin/reversals` | Gives back what a payment took (`{ "ref": ... }`), and takes a transfer back from the wallet it went to; used by flows' cleanup |
| Fault switch | `GET` / `PUT /api/admin/fault` | `none`, or `double-fee`: cash-outs take the fee twice but still report the normal fee |
| Reset | `POST /api/admin/reset` | Puts the wallets back to their starting balances and removes all transactions |
| USSD menu | `POST /ussd` (`*123#`) | The customer's menu over the CON/END callback ([USSD steps](ussd.md)): **1** balance (PIN), **2** withdraw cash (agent number, amount, a confirmation with the fee, PIN), **3** mini statement (PIN, last three transactions), **4** send money (the recipient's number, amount, a confirmation with their name and the fee, PIN), **5** buy airtime (**1** my number or **2** another number, amount, PIN). Cash-outs here take the same fault |
| Receipt SMS | SMPP to [Telco Sim](telco-sim.md) | After each payment, Demo Money sends the customer a receipt from `DemoMoney`: *Confirmed. TX...: KES 500 withdrawn at agent 40211 (...). Fee KES 10. New balance KES 4,490.*, *... KES 300 sent to Brian Mwangi (254700000002). Fee KES 5. New balance ...* or *... KES 100 airtime bought for 2547.... New balance ...*. The recipient of a transfer gets *... You have received KES 300 from Amina Otieno (254700000001). New balance ...* Set by `DEMO_MONEY_SMPP_HOST` and its neighbours ([Docker Compose](../operations/docker-compose.md)); without a host, no SMS is sent |
| Agent portal | `/portal/login` | An agent logs in with their agent number and the portal password, then opens **Transaction history** |
| Wallets database | `demo_money` on the stack's Postgres | Tables `wallets`, `agents` and `transactions` (with `kind` and `counterparty`); flows read them through the read-only login `demo_money_reader` |

Every `/api/` call needs `Authorization: Bearer <token>`. The cash-out fee is 10 up to 1,000 and 25 above; sending
money costs 5 up to 1,000 and 15 above; airtime has no fee. The customers are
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
printf '%s' 'choose-an-inbox-token'          > secrets/telco_sim_token
printf '%s' 'pick8chr'                        > secrets/telco_sim_smpp_password   # at most 8 characters
docker compose --env-file .env --profile demo up -d demo-money telco-sim
curl http://127.0.0.1:8070/health
```

On first start it creates the `demo_money` database on the stack's Postgres, its tables, the made-up customers and
agent, and the read-only login `demo_money_reader`. Open <http://127.0.0.1:8070/portal/login> to see the portal.

## 2. Run the cash-out flow

The flow is [`examples/demo/flows/payments/cash-out.flow.yaml`](../../examples/demo/flows/payments/cash-out.flow.yaml):

1. **Before the test**: note the customer's wallet balance (database).
2. Dial `*123#`, choose **2**, and withdraw 500 at agent 40211 with the PIN; check the confirmation screen shows the
   KES 10 fee and save the reference from the last screen (USSD).
3. Check the transactions API shows it as completed (API).
4. Check the balance went down by the amount plus the fee: 500 + 10 (database).
5. Wait for the receipt SMS that names the reference, and check it says *KES 500 withdrawn at agent 40211* (SMS,
   from [Telco Sim](telco-sim.md)'s inbox).
6. Log in to the agent portal and check the transaction shows **Completed** (web).
7. **Afterwards**: reverse the withdrawal, so every run starts from the same balance (API).

It is the reference flow: the cross-channel cash-out of
[`examples/flows/payments/cash-out.flow.yaml`](../../examples/flows/payments/cash-out.flow.yaml), run against a
real system. `examples/demo/env/local.yaml` names Demo Money's USSD callback (`ussd:`) and Telco Sim's inbox
(`sms:`). Run it from the repository root, with Demo Money and Telco Sim started (section 1) and the secrets as
`CW_SECRET_*` variables:

```bash
export CW_SECRET_DEMO_MONEY_TOKEN=$(cat deploy/compose/secrets/demo_money_token)
export CW_SECRET_DEMO_AGENT_PASSWORD=$(cat deploy/compose/secrets/demo_agent_password)
export CW_SECRET_DEMO_PIN=$(cat deploy/compose/secrets/demo_pin)
export CW_SECRET_DEMO_MONEY_READER_PASSWORD=$(cat deploy/compose/secrets/demo_money_reader_password)
export CW_SECRET_TELCO_SIM_TOKEN=$(cat deploy/compose/secrets/telco_sim_token)
node apps/cli/dist/bin.js run examples/demo/flows/payments/cash-out.flow.yaml --env-file examples/demo/env/local.yaml
```

If you moved Chainwright's Postgres with `POSTGRES_PORT` in `deploy/compose/.env`, change `port` in
`examples/demo/env/local.yaml` to match. The web step needs Playwright's Chromium
(`npx playwright-core install chromium chromium-headless-shell`).

```text
✓ (setup) before [Database] Note the customer's wallet balance 43 ms
✓ dial [USSD] Dial *123# and withdraw 500 at agent 40211 86 ms
✓ verify_api [API] Check the transactions API shows the withdrawal as completed 6 ms
✓ verify_db [Database] Check the wallet balance went down by the amount plus the fee 7 ms
✓ receipt [SMS] Check the customer gets the receipt by SMS 10 ms
✓ portal [Web] Check the agent portal lists the withdrawal as completed 2492 ms
✓ (teardown) reverse [API] Reverse the withdrawal to clean up 8 ms

Run passed: 7 passed, 0 failed, 0 not compiled, 0 skipped in 2.7 s
```

## 3. Switch on the bug

The `double-fee` fault takes the fee twice from the wallet while the USSD screens and the API still report a fee of
10. The USSD and API checks pass, and only the database check sees the difference:

```bash
curl -X PUT http://127.0.0.1:8070/api/admin/fault \
  -H "Authorization: Bearer $CW_SECRET_DEMO_MONEY_TOKEN" -H 'content-type: application/json' -d '{"fault":"double-fee"}'
node apps/cli/dist/bin.js run examples/demo/flows/payments/cash-out.flow.yaml --env-file examples/demo/env/local.yaml
```

```text
✗ verify_db [Database] Check the wallet balance went down by the amount plus the fee 5 ms
    rows[0].balance: expected to be 4490, got 4480
- receipt [SMS] Check the customer gets the receipt by SMS
    Skipped because an earlier step did not pass
- portal [Web] Check the agent portal lists the withdrawal as completed
    Skipped because an earlier step did not pass
✓ (teardown) reverse [API] Reverse the withdrawal to clean up 6 ms

Run failed: 4 passed, 1 failed, 0 not compiled, 2 skipped in 0.1 s
```

The cleanup still runs and gives back everything that was taken.

The receipt SMS gives the bug away too: Demo Money's receipt reports the balance it really left (*New balance KES
4,480*), so a check on that line would also fail. The flow leaves it to the database step.

Switch the fault off with `{"fault":"none"}`, or
start Demo Money with `DEMO_MONEY_FAULT=double-fee` in `deploy/compose/.env`. `POST /api/admin/reset` puts the
wallets back if a run was stopped before its cleanup.

## 4. The demo in the full stack

The same demo, the way a team uses Chainwright: the test lives in a project, runs from the studio through Temporal,
keeps its evidence in storage, and is written in plain English. Start the stack first
([Docker Compose](../operations/docker-compose.md)), with the default tests folder (`CW_FLOWS_DIR` unset: the
repository's `examples` folder).

### Seed the demo in one command

```bash
npm run build
npm run demo:seed
```

```text
Wrote secrets: demo_money_token, demo_agent_password, demo_money_reader_password, demo_pin, demo_jira_token, telco_sim_token, telco_sim_smpp_password (in deploy/compose/secrets/)
Starting Demo Money, Demo Jira and Telco Sim (docker compose --profile demo up -d --build --wait demo-money demo-jira telco-sim)...
Project "demo" created (tests folder demo/flows)
Environment "stack" created
Jira: failed runs are filed in Demo Jira (http://demo-jira:8071); see them at http://127.0.0.1:8071
```

It does four things, and running it again changes nothing that is already right:

1. Writes the demo's secret files in `deploy/compose/secrets/` when they are missing: random values, and the PIN
   1357 (the made-up customer's). Files you already wrote are kept.
2. Builds and starts Demo Money, **Demo Jira** (below) and [Telco Sim](telco-sim.md), the stand-in SMS centre, with
   the `demo` profile and waits until they are healthy (`--no-start` skips this).
3. Creates the **Demo Money** project (slug `demo`, tests folder `demo/flows`, so it holds this demo's flows) and its
   **stack** environment, [`examples/demo/env/stack.yaml`](../../examples/demo/env/stack.yaml): Demo Money, its
   database, its USSD callback and Telco Sim's inbox by their Compose names (`demo-money`, `postgres`, `telco-sim`),
   as the API and the orchestrator reach them.
4. Links the project to Demo Jira, so failed runs file issues there. When you have linked the project to your own
   Jira site instead ([Defects in Jira](jira.md)), that link is kept.

It signs in to the API with `CW_TOKEN` (an all-projects token with the Admin role or higher) or, when that is not
set, `CW_BOOTSTRAP_TOKEN` from `deploy/compose/.env`. `CW_API_URL` changes the address (default
`http://127.0.0.1:3000`).

### Run it from the studio

Open the studio (<http://localhost:3001>), sign in as a Runner or above, and pick the **Demo Money** project. On
**Tests**, open **Agent cash-out** and choose **Run this test** with the **stack** environment
([Studio](studio.md#runs)).

The API starts the run as a Temporal workflow, and an orchestrator worker runs one activity per step (watch it in
the Temporal UI, <http://localhost:8233>). The run page fills in as each step finishes: the query and the row it
returned, each request and response (the token and PIN shown as `••••`), the USSD screens, the receipt SMS and
how long the run waited for it, and for the portal step the browser's
actions and a screenshot of the transaction history. The screenshot and transcript are kept in evidence storage
and opened through short-lived links.

### See the failure on the run page

Switch on the bug, run the test again from the studio, then switch it off:

```bash
TOKEN=$(cat deploy/compose/secrets/demo_money_token)
curl -X PUT http://127.0.0.1:8070/api/admin/fault -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"fault":"double-fee"}'
# ... run the test in the studio ...
curl -X PUT http://127.0.0.1:8070/api/admin/fault -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"fault":"none"}'
```

The run fails and its page opens on the failed step: **Check the wallet balance went down by the amount plus the
fee**, with `rows[0].balance: expected to be 4490, got 4480` and the balance it read. The USSD and API steps
before it passed, since both still report a fee of 10. The SMS and portal steps are skipped, and **Reverse the withdrawal to clean
up** passed, so the wallet is back at 5,000.

### Write it in plain English

The flow above was written by hand. To write it as a business tester would, sign in as an Author or above, choose
**New test** on the Tests page, give it a name (for example *Agent cash-out (plain English)*) and these steps:

| When | Channel | Sentence |
|---|---|---|
| Before the test | DB | In the demo_money database, read the balance of the wallet whose msisdn is 254700000001 from the wallets table and save it as balance. |
| Step | API | POST to ${env.demoMoney}/api/cash-outs with bearer token secrets.demo_money_token and body msisdn 254700000001, agent 40211, amount 500 and pin secrets.demo_pin. Expect status 201, state COMPLETED and fee 10. Save the ref field as txnRef. |
| Step | API | GET ${env.demoMoney}/api/transactions/ with the saved txnRef at the end of the path, with the same bearer token. Expect status 200, state COMPLETED and amount 500. |
| Step | DB | In the demo_money database, check the wallet balance of 254700000001 now equals ${before.balance - 510}. |
| Step | Web | Open /portal/login, log in with agent number 40211 and password secrets.demo_agent_password, then open Transaction history. |
| Step | Web | Check the row for the saved txnRef shows Completed. |
| Afterwards | API | POST to ${env.demoMoney}/api/admin/reversals with the same bearer token and body ref set to the saved txnRef. Expect status 200. |

Choose the **stack** environment, tick **Explore the real pages**, and **Ask the Author to write the steps**
([Writing tests in plain English](studio.md#writing-tests-in-plain-english)). The Author needs a model on the AI
gateway ([AI Author](ai-author.md)). It is offered the environment's setting, secret and database connection
names, so it uses `${env.demoMoney}`, `${secrets.demo_pin}` and `connection: demo_money`. Before writing a web
step, the API runs the earlier steps for real and shows the Author the page they reach, named under the step as
**Page used:**. No earlier step opens a page for the first web step, so it is written against the start page (the
environment's web base URL, which Demo Money sends to `/portal/login`); the check is a step of its own so that it
is written against the real transaction history (`/portal/transactions`). Read what it wrote, **Save test**, and
run it like the hand-written one. Checked with an NVIDIA Nemotron model on the gateway: the written test passed all
7 steps. Models do not write the same thing every time: when a step comes back wrong, change its sentence or ask
again.

Exploring runs the cash-out for real each time the Author writes a web step, and cleanup steps are not run then;
`POST /api/admin/reset` puts the wallets back.

## 5. The failure filed in Jira

When a run of the demo project fails, Chainwright files the failing test as a Jira issue
([Defects in Jira](jira.md), [ADR 0033](../adr/0033-jira-defects.md)). Without a Jira account, the demo files it in
**Demo Jira**, a small stand-in that `npm run demo:seed` starts on <http://127.0.0.1:8071>
([ADR 0042](../adr/0042-demo-jira-stand-in.md)). It answers only the Jira calls Chainwright makes, shows the issues as
web pages, and keeps them in memory, so they are gone when it restarts.

Switch on the bug and run the test from the studio, as in [See the failure on the run page](#see-the-failure-on-the-run-page).
A few seconds after the run ends:

- The run page lists the issue under **Jira**: **DM-1** filed for `payments/cash-out.flow.yaml`. The link names
  `http://demo-jira:8071/browse/DM-1`, the address the API uses inside Docker; open
  <http://127.0.0.1:8071/browse/DM-1> in your browser instead.
- Demo Jira shows **DM-1: Agent cash-out fails at "Check the wallet balance went down by the amount plus the fee"**,
  a Bug labelled `chainwright` and `demo`, with the failing step, the cause (`rows[0].balance: expected to be 4490,
  got 4480`), the environment, who started the run and a link to the run in the studio.
- Run it again while the bug is still on: no second issue is filed. The new failure is added to DM-1 as a comment,
  and the run page says "this failure was added to the open issue for" the test.
- **Mark as done** on DM-1 (as fixing the defect would), and the next failure files a new issue, DM-2.

Switch the bug off and run again: the test passes and files nothing.

**With your own Jira site:** link the demo project in **Project settings → Defects in Jira** (an Admin or Owner, with
the account's API token in `deploy/compose/secrets/`, see [Defects in Jira](jira.md)). The seed keeps that link when
you run it again, and the same failure is filed in your Jira project.

## The whole loop

1. `npm run demo:seed` puts Demo Money, Demo Jira, the project and its environment in the stack.
2. In the studio, a tester writes the cash-out in plain English, and the AI Author writes the technical part against
   the real API, database and portal pages ([section 4](#write-it-in-plain-english)).
3. The test runs from the studio through Temporal; its requests, queries, screenshots and browser actions are kept in
   evidence storage and shown on the run page ([section 4](#run-it-from-the-studio)).
4. A developer ships the double fee. The API still reports a fee of 10, so a check of the API alone passes; the balance
   check fails, and the run page shows by how much ([section 4](#see-the-failure-on-the-run-page)).
5. The failure is filed in Jira once, with the evidence linked, and later failures add to that issue
   ([section 5](#5-the-failure-filed-in-jira)).

## Running Demo Money without Docker

After `npm run build`, without a database (data in memory, so the flow's database steps cannot run):

```bash
DEMO_MONEY_API_TOKEN=... DEMO_MONEY_AGENT_PASSWORD=... node services/demo-money/dist/main.js
```

Settings are listed at the top of `services/demo-money/src/main.ts`: the Postgres server (`DEMO_MONEY_DB_HOST`,
`DEMO_MONEY_DB_PORT`, `DEMO_MONEY_DB_USER`, `DEMO_MONEY_DB_PASSWORD`, `DEMO_MONEY_DB_NAME`), the reader password
(`DEMO_MONEY_READER_PASSWORD`), the address (`DEMO_MONEY_HOST`, `DEMO_MONEY_PORT`) and `DEMO_MONEY_FAULT`. The token
and passwords can come from files with `_FILE` names.
