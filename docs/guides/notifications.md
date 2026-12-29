# Notifications in Slack and Teams

A project can post its runs to Slack or Microsoft Teams: when a run fails, when the tests pass again after a failure, or after every
run. Each message says how many tests failed, names the first failing tests with the step and the cause, and links
to the run in the studio. How it works is in [ADR 0051](../adr/0051-run-notifications.md). Settings in the studio
follow in build plan slice 14.3; until then, set them through the API.

You need:

1. a way into the channel: a Slack incoming webhook or bot token, or a Teams workflow webhook;
2. that secret on the server;
3. the project's channels and rules.

## 1. A webhook or a bot token

### Slack

**Incoming webhook (simplest).** At <https://api.slack.com/apps>, choose **Create New App**, then **From scratch**,
name it `Chainwright` and pick your workspace. Open **Incoming Webhooks**, turn them on, choose **Add New Webhook to
Workspace** and pick the channel. Copy the webhook URL (`https://hooks.slack.com/services/...`). Anyone with the URL
can post to the channel, so treat it like a password. One webhook posts to one channel.

**Bot token (one app, many channels).** In the same app, open **OAuth & Permissions**, add the bot scope
`chat:write`, and install the app to the workspace. Copy the **Bot User OAuth Token** (`xoxb-...`). In each channel
it should post to, type `/invite @Chainwright`.

### Microsoft Teams

Teams posts through a **workflow webhook** (the Workflows app; the older Office 365 connectors are being retired).
In the Teams channel, open **⋯**, then **Workflows**, and choose the template **Post to a channel when a webhook
request is received**. Name it `Chainwright`, pick the team and channel, and finish. Copy the URL it shows (it
contains a `sig=` signature). Anyone with the URL can post to the channel, so treat it like a password. One webhook
posts to one channel, as the workflow says; to change the channel, edit the workflow.

## 2. Put the secret on the server

The API reads the secret when it posts; the database only holds the secret's **name**.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md#secrets-for-runs)):

```bash
printf '%s' 'https://hooks.slack.com/services/T000/B000/XXXX' > deploy/compose/secrets/slack_webhook_url
# or, for a Slack bot token:
printf '%s' 'xoxb-...' > deploy/compose/secrets/slack_bot_token
# or, for a Teams workflow webhook:
printf '%s' 'https://...logic.azure.com/workflows/...&sig=...' > deploy/compose/secrets/teams_webhook_url
```

Git ignores the files in `deploy/compose/secrets/`. **Running the API yourself:** put the same files in the folder
`CW_SECRETS_DIR` points at. Set `CW_STUDIO_URL` to the studio's address as people reach it, so messages link to the
run.

## 3. Channels and rules

As an Admin, set them with `PUT /v1/projects/<project>/notifications`:

```bash
curl -sS -X PUT "$CW_API/v1/projects/payments/notifications" \
  -H "Authorization: Bearer $CW_TOKEN" -H 'content-type: application/json' \
  -d '{
    "channels": [
      { "name": "alerts", "type": "slack" },
      { "name": "payments", "type": "slack", "tokenSecret": "slack_bot_token", "channel": "#payments" },
      { "name": "qa-team", "type": "teams" }
    ],
    "rules": [
      { "channel": "alerts", "when": "failure" },
      { "channel": "alerts", "when": "recovery" },
      { "channel": "payments", "when": "every_run", "environments": ["production"] },
      { "channel": "qa-team", "when": "failure" }
    ]
  }'
```

**Channels.** Each has a `name` that rules use (lower-case letters, digits and dashes) and a `type`, `slack` or
`teams`. A Teams channel uses the workflow webhook in the secret `teams_webhook_url`; name another with
`webhookSecret`. A Slack channel with no secret uses an incoming webhook from the secret `slack_webhook_url`; name another with
`webhookSecret`. A channel with `tokenSecret` posts with that bot token to `channel` (`#name` or a channel id such
as `C0123456789`).

**Rules.** Each names a `channel` and `when` it posts:

| `when` | Posts for |
|---|---|
| `failure` | every run that fails, or ends in error |
| `recovery` | a passing run when the last run of the same tests in the same environment failed |
| `every_run` | every finished run, cancelled ones included |

"The same tests" means the same paths, tags and row were chosen. Add `environments` to a rule to post only for
runs in those environments. However many rules match, a run posts **once** to each channel.

Every secret the channels name must be set when you save (`409 notification_secret_missing` says which is not);
the settings are not checked with Slack or Teams until a message is sent. Runs that finished before the first save post
nothing. `GET` shows the settings, and `DELETE` removes them.

## What a message looks like

> :x: **Payments: the run failed in staging (2 of 5 tests failed)**
> • **Agent cash-out** (`smoke/cash-out.flow.yaml`) at "The service answers": status: expected 200, got 500
> • **Balance** (`smoke/balance.flow.yaml`) at "Check the balance": balance: expected 900, got 1000
> Environment: staging · Started by: A schedule · Took 1 min 4 s · Run 6f1c…
> [Open the run]

A recovery starts with :white_check_mark: and says *the run passed again*. At most five failing tests are named;
the message counts the rest. In Teams the same message is an Adaptive Card: the headline in red (failed), green
(passed or recovered) or amber (could not finish), the failing tests, the facts as a list, and an **Open the run**
button.

## When a message does not arrive

Messages go through the connector outbox: when Slack or Teams is busy or cannot be reached, the API tries again later (after
30 seconds, then twice as long each time). When Slack refuses (the webhook was removed, the channel was archived,
the token is wrong, or the bot is not in the channel), or Teams does (the workflow was deleted or turned off, or
its URL lost the signature), the message is given up and the API log says why; fix the secret, invite the app or
turn the workflow back on, and the next run posts.
