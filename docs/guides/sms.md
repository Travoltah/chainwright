# SMS steps

An SMS step waits for a text message, such as a receipt or a one-time PIN, that the system under test sends during
the run. The system sends its SMS to [Telco Sim](telco-sim.md), a stand-in SMS centre, instead of a real one;
Chainwright reads Telco Sim's inbox ([ADR 0045](../adr/0045-sms-via-telco-sim.md)).

SMS steps run in `cw run`, and from the API and the studio, where long waits hold no worker (below).

## 1. Point the system at Telco Sim

Start Telco Sim (`docker compose --profile telco up -d telco-sim` in `deploy/compose`), then set the system's SMS
settings to send to it, over SMPP or HTTP. The [Telco Sim guide](telco-sim.md) has the address, system id and
password, and the secrets.

## 2. Add an `sms:` section to the environment file

```yaml
sms:
  inbox: http://127.0.0.1:8072      # Telco Sim's address (inside Compose: http://telco-sim:8072)
  tokenSecret: telco_sim_token      # the secret holding the inbox token
  pollInterval: 1s                  # how often to look (default 1s)
```

The file holds no secret values. For `cw run`, put the token in `CW_SECRET_TELCO_SIM_TOKEN`:

```bash
export CW_SECRET_TELCO_SIM_TOKEN=$(cat deploy/compose/secrets/telco_sim_token)
```

## 3. Write the step

```yaml
  - id: receipt_sms
    name: The customer gets a receipt by SMS
    channel: sms
    waitFor:
      to: "${data.msisdn}"           # the phone number (required)
      from: DemoMoney                # the sender id (optional)
      contains: "${cash_out.txnRef}" # text the message must contain (optional, case-sensitive)
      timeout: 60s                   # how long to wait (default 30s)
    extract: { otp: "regex:code (\\d{6})" }
    assert:
      text: "contains:KES 500"
```

The step looks in the inbox every `pollInterval` until a message matches, then passes. Which messages count:

- **Only messages that arrived after the run started.** A message from an earlier run never matches, even one with
  the same text. A message the system sent during an earlier step of this run does match, which is the usual case: the
  cash-out step causes the receipt, and the SMS step after it waits for it. In a run over a dataset, each row's run
  has its own start.
- **One message per step.** A message an earlier SMS step of the same run matched is skipped, so a flow that asks
  for two one-time PINs gets the second one at its second SMS step.
- **Numbers and sender ids match loosely.** Spaces, dashes and a leading `+` are ignored, so `+254 700 000001`
  matches `254700000001`, and sender ids ignore case.
- **The earliest match wins** when several messages match.

## Outputs

| Output | Meaning |
|---|---|
| `id` | The inbox's id for the message |
| `text` | The message text. Regex extraction reads it |
| `from`, `to` | The sender id and the phone number, as the system sent them |
| `receivedAt` | When Telco Sim received it (ISO time) |
| `waitedMs` | How long the step waited for it |

The message is also the step's evidence.

## When no message arrives

The step fails (status `failed`):

```text
✗ receipt_sms [SMS] The customer gets a receipt by SMS 60012 ms
    No SMS to 254700000001 from DemoMoney containing "TX9F2K" arrived within 60s.
```

Its evidence lists the latest five messages to that number, so a receipt with the wrong text or amount is easy to
spot. When there are none at all, the evidence says so, which usually means the system is not sending to Telco Sim.

The step stops with `error` instead when it cannot read the inbox: no `sms:` section, a `tokenSecret` that names a
secret that is not set, a token the inbox refuses, or an inbox that cannot be reached. Each message says what to fix.

## Timeouts

The step's time limit is its wait plus 5 seconds (35 seconds by default), so the wait always ends first. A step-level
`timeout` replaces that limit. With `retry`, each attempt waits again for up to `waitFor.timeout`.

## From the API and the studio

Give the environment an `sms:` section (the studio's environment form takes it in the YAML box, next to `ussd:`).
Inside Docker Compose, use `inbox: http://telco-sim:8072`, and add the token secret's file to
`deploy/compose/secrets/` (`telco_sim_token`; `npm run demo:seed` writes it). The environment lists `tokenSecret`
among its secrets on its own.

Runs started from the API go through Temporal, and SMS steps run on the `chainwright-telco` queue. A wait with more
than 30 seconds left checks the inbox for 5 seconds, then waits 10 seconds in a Temporal timer before the next
check, so a `timeout: 30m` wait holds no worker, and a worker that restarts during it changes nothing. A message
can therefore be noticed up to 10 seconds after it arrives. The run page shows the message the step received.

## Try it

[`examples/flows/sms-otp.flow.yaml`](../../examples/flows/sms-otp.flow.yaml) sends a one-time PIN through Telco Sim's
HTTP API (standing in for the system under test), then waits for it and reads the PIN:

```bash
export CW_SECRET_TELCO_SIM_TOKEN=$(cat deploy/compose/secrets/telco_sim_token)
node apps/cli/dist/bin.js run examples/flows/sms-otp.flow.yaml --env-file examples/env/telco-sim.yaml
```

```text
Running One-time PIN by SMS (examples/flows/sms-otp.flow.yaml)
✓ send_otp [API] Send the one-time PIN (standing in for the system under test) 50 ms
✓ otp_sms [SMS] Wait for the SMS and read the PIN 31 ms

Run passed: 2 passed, 0 failed, 0 not compiled, 0 skipped in 0.1 s
```
