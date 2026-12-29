# 0051: Projects post finished runs to chat channels by rules, through the connector outbox

- Status: Accepted
- Date: 2026-12-29

## Context

Milestone 14 tells teams about runs where they already talk: Slack first (slice 14.1), Microsoft Teams next (14.2),
and settings in the studio after that (14.3). Teams want to hear about failures, and about the run that shows a
failure is fixed, without a message for every passing run. Jira defects (ADR 0033) already show the pattern for
writing to an outside service: settings on the project that name secrets, a sweep over finished runs, and the
connector outbox (ADR 0029) for retries.

## Decision

- A project has one `notifications` setting (`PUT /v1/projects/:projectId/notifications`, Admin): **channels**,
  each with a name and a type, and **rules**, each naming a channel and when it posts: `failure` (every run that
  ends `failed` or `error`), `recovery` (a run that passes when the last decided run of the same tests in the same
  environment failed) or `every_run`, optionally only in some environments. One setting with both lists, rather
  than one endpoint per service, so Teams and the studio add to it instead of beside it.
- "The same tests" means the same paths, tags, excluded tags and row in the run selection; cancelled and incomplete
  runs are skipped when looking back, so a cancelled run neither breaks nor causes a recovery.
- Channels hold only **names of secrets**. A Slack channel uses an incoming webhook (the secret holds its URL, which
  is itself a credential) or a bot token with a channel name. Every named secret must be set when the settings are
  saved; nothing is posted to check them, since a webhook can only be checked by posting (the studio's test
  message button in 14.3 does that on request).
- `RunNotifier` in the API looks at finished runs with no `notified_at` that finished after the settings were first
  saved. Each run's matching rules pick channels; each picked channel gets **one** outbox entry, keyed
  `notify:<run id>:<channel>`, so a run never posts twice to a channel even when several rules match or the sweep
  repeats. The run is then marked `notified_at`.
- The message is a `RunNotice` (in `@chainwright/connector-sdk`): the headline, test counts, up to five failing
  tests with their step and cause, environment, who started it, duration and a link to the run in the studio. Each
  chat connector only formats it, so Teams reuses the same notice.
- `@chainwright/slack` posts with Block Kit blocks and a plain-text fallback, escaping `&`, `<` and `>` so test
  names cannot mention people or make links. Slack being busy (429, 5xx, unreachable) is retried by the outbox; a
  refusal (a removed webhook, a wrong token, a channel the bot is not in) is given up with the reason.
- `@chainwright/teams` (slice 14.2) posts the same notice as one Adaptive Card (version 1.4) through a Teams
  workflow webhook, the replacement for Office 365 connectors; the webhook URL, with its signature, is the secret.
  Markdown characters that make links or emphasis are escaped in names.
- A test message (slice 14.3, **Send a test message** in Project settings) is posted straight away, not through the
  outbox, so Slack's or Teams' answer is shown to the person who asked; nothing is retried later.
- Notifications do not wait for triage, so a failure is posted within seconds.

## Consequences

- A failure posts every time it happens; teams that want less noise use `recovery` plus an environment filter, or
  later rules (such as "only the first failure") can be added to the same setting.
- A webhook post cannot carry an idempotency key, so if Slack takes a message but its answer is lost the retry
  posts it again. This is rare and harmless next to a missed failure.
- The settings are saved without contacting Slack, so a wrong webhook shows up as a given-up outbox entry with the
  reason, not as an error when saving.

## Alternatives considered

- **Notifications as flow or environment settings:** they would travel with test files, but the same tests run in
  several projects and environments with different audiences; who to tell is a project decision.
- **Posting from the run executors:** both executors (in-process and Temporal) would need the logic, and a post
  would delay the run's end. The sweep sees runs from either executor, as Jira defects and triage do.
- **One endpoint per service (`/slack`, `/teams`):** simpler now, but rules would be split across services and the
  studio would need one form per service.
