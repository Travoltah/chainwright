# 0029: Connectors share one SDK, and every outside write goes through an outbox

- Status: Accepted
- Date: 2026-12-01

## Context

Milestone M5 connects Chainwright to GitHub (a source of flows, pull request triggers, commit statuses) and Jira
(defects). Later milestones add Slack, Teams, TestRail, Figma and many more ([integrations](../architecture/integrations.md)).
Each of them takes webhooks in, writes to the service, needs credentials, and can be down. Done one connector at a
time, the same four problems get solved slightly differently each time:

- a webhook from the internet must be proved to come from the service before anything reads it;
- a write must survive the service being down for a while, but a retry must never write twice ("exactly one Jira
  issue" is part of M5's done-when);
- several API instances may run at once, so two of them must not deliver the same write;
- people need to see when a connector stops working, preferably before its token runs out.

## Decision

1. **One package, `packages/connector-sdk`**, that every connector is built on. A connector is a plain object with
   an id, a name, how it signs in, and up to four capabilities: **triggers** (a verified webhook becomes a decision
   to start a run or to ignore the event, with a reason), **sources** (read stories, specs, designs), **sinks**
   (write results, defects, statuses) and **notify** (send messages). `defineConnector` checks the shape when it
   loads and says what is wrong in plain words; `ConnectorRegistry` holds the connectors one process knows.
2. **Credentials by name only.** A connector lists the secret names it needs (`auth.secrets`); handlers read the
   values through `ctx.secret(name)` from the secret store at the moment they need them. Settings such as a Jira
   site or project key come in `ctx.settings` and never hold secrets. This follows ADR 0016.
3. **Webhooks are verified by HMAC before they are read.** Each connector with triggers declares its
   `WebhookScheme`: the signature header, its prefix, algorithm and encoding, and optionally a signed timestamp with
   a tolerance, which refuses replays of old webhooks. `verifyWebhook` compares in constant time and returns a
   reason and a plain message; `receiveWebhook` answers 401 for a refused webhook and 400 for a body that is not
   JSON. GitHub's scheme (`X-Hub-Signature-256: sha256=<hex>`) ships with the SDK.
4. **Every outside write goes through an outbox.** Sinks and notify are never called directly: code enqueues an
   entry with an **idempotency key** that names the write (for example the run and the failing flow), and a worker
   delivers due entries.
   - The key is unique per connector. Enqueuing the same key again returns the first entry, delivered or not, so
     a retried run or a repeated webhook writes nothing new. The sink also gets the key, to pass to services that
     accept one or to look for an earlier write.
   - A failure is retried after a wait that doubles from 30 seconds, capped at an hour and spread between half and
     all of it; after 8 attempts (about an hour) the entry is given up (`dead`) with the last error. A sink throws
     `PermanentDeliveryError` when trying again cannot help, and `RetryLaterError` to wait as long as the service
     asks (HTTP 429).
   - Workers **claim** due entries with a lease (twice the delivery time limit, 60 seconds by default). In Postgres
     the claim is one `update … where id in (select … for update skip locked)`, so two workers never take the same
     entry. A worker that stops mid-delivery loses its lease and another takes over; the stopped worker's late
     outcome is not recorded, because each outcome names the attempt it belongs to.
   - What the sink returns (for example `{ issueKey: "PAY-12" }`) is stored with the entry, so later code can find
     the issue a run created.
5. **The outbox lives in the control-plane database**: table `connector_outbox` (migration `0006`), with a
   unique key on connector and idempotency key, a status check (`pending`, `delivering`, `delivered`, `dead`) and
   entries removed with their project. An in-memory store with the same behaviour serves tests and one-off tools;
   both run the same contract tests.
6. **Health checks.** Each connector's `health()` says whether the service answers and the credentials work.
   `checkHealth` adds a time limit (10 seconds), turns an error into a `down` status that says why, and marks a
   connector `degraded` 7 days before its token runs out and `down` once it has, with what to do.

## Consequences

- GitHub (5.2 to 5.4) and Jira (5.5) are mostly mapping work: they get verification, retries, no duplicates and
  health from the SDK. "A failure creates exactly one Jira issue" rests on the outbox key.
- Delivery is at least once. A sink that succeeds at the service but whose outcome is lost (the process dies just
  after the call) is called again with the same key, so sinks must look for their earlier write or use the
  service's own idempotency support. The SDK's tests show the pattern.
- Writes are not instant: they are delivered on the worker's next round. The API runs the worker once connectors
  are wired in (5.2 onwards), polling every few seconds.
- A `dead` entry stays until someone looks at it; retrying it by hand and showing entries on an Integrations
  screen come with the first connector that needs them.
- The connector interface in [integrations](../architecture/integrations.md) is now the built one; OAuth sign-in
  flows and token refresh are left to the connectors that need them (Jira Cloud, Figma).

## Alternatives considered

- **Call the service directly, with retries in the request.** Simple, but a crash or a long outage loses the write,
  and retries inside requests duplicate it when the first try actually succeeded.
- **Temporal activities for every write.** Temporal is optional (`CW_RUN_EXECUTOR=inprocess` must keep working),
  and an activity retry still needs an idempotency key to avoid duplicates. An outbox row works in both modes and
  is easy to show on a screen.
- **A message queue (NATS, Redis streams).** Another service to run for a few writes a minute; the database the API
  already uses gives transactions with the run's own rows and `skip locked` gives safe claiming.
- **Verify webhooks in each connector.** Easy to get subtly wrong (a plain string compare leaks timing, a parsed
  and re-serialised body no longer matches its signature); one tested function avoids that.
