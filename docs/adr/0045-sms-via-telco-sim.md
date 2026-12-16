# 0045: SMS steps read the inbox of Telco Sim, a stand-in SMS centre the system under test sends to

- Status: Accepted
- Date: 2026-12-15

## Context

Mobile-money processes end with an SMS: the receipt for a cash-out, a one-time PIN, a reminder that a loan is due.
The flow format has had `sms` steps since 0.1 (`waitFor: { to, from, contains, timeout }`), and the reference cash-out
flow waits for its receipt, but nothing could run them (build plan M9).

In a real network the system under test hands each SMS to an SMS centre (SMSC), usually over SMPP 3.4, or to an SMS
provider's HTTP API (Africa's Talking, Infobip, Twilio). The message then reaches a phone. A test needs to see the
message without a phone, a SIM card or a paid provider, and it must not confuse a new message with one sent by an
earlier run.

Test environments already point their systems at a test SMSC or a provider sandbox. Chainwright can be that SMSC.

## Decision

1. **Telco Sim** (`services/telco-sim`) is a stand-in SMS centre. The system under test sends SMS to it, and
   Chainwright reads what arrived. It keeps messages in memory (the latest 10,000) and accepts them two ways:
   - **SMPP 3.4** on port 2775: `bind_transmitter` and `bind_transceiver` with a system id and password,
     `submit_sm` (answered with a message id), `enquire_link`, `unbind`, and `generic_nack` for anything else. When a
     `submit_sm` asks for a delivery receipt, Telco Sim sends a `deliver_sm` receipt (`stat:DELIVRD`) on transceiver
     binds, or to a receiver bound with the same system id. Messages in GSM 7-bit, Latin-1 and UCS-2 (data coding 0, 3 and 8) are decoded to text; long messages sent
     with a user data header are joined.
   - **HTTP** on port 8072: `POST /api/messages` with `{ from, to, text }` and a bearer token. Provider-shaped send
     APIs (for example Africa's Talking's form) can be added beside it later.
2. **Its own small SMPP codec**, not a library. The only maintained-looking package (`smpp` on npm) has been a release
   candidate since 2022. The subset Telco Sim needs is a few PDUs of a fixed binary format, tested against a client
   built from the same codec and against PDUs written out byte by byte from the specification.
3. **The inbox API** is `GET /api/messages?to=&since=&now=&limit=`, with the same bearer token. Each message has `id`,
   `from`, `to`, `text`, `receivedAt` and `via` (`smpp` or `http`). An inbox page at `/` lists recent messages for
   people. Credentials (the SMPP password and the HTTP token) come from secret files, as Demo Money's do.
4. **Environment files get an `sms:` section.** It holds no secret values:

   ```yaml
   sms:
     inbox: http://telco-sim:8072      # Telco Sim's address (required)
     tokenSecret: telco_sim_token      # the secret holding the inbox token
     pollInterval: 1s                  # how often to look (default 1s)
   ```

5. **The step.** `waitFor.to` is the phone number. `from` (the sender id) and `contains` (text the message must
   contain) narrow the match, and `timeout` is how long to wait (default 30s). The step passes when a matching
   message arrives. Its outputs are `id`, `text`, `from`, `to`, `receivedAt` and `waitedMs`, and regex extraction reads
   `text`, so `extract: { otp: "regex:code (\\d{6})" }` works.
6. **Only messages that arrived after the run started count** (changed in build plan 9.3; see the note below).
   For a dataset, each row's run has its own start. A message an earlier SMS step of the same run already matched
   is skipped, so two waits for one-time PINs never take the same message. The adapter sends the run's start as
   `since` and its own current time as `now`; Telco Sim shifts `since` by the difference between its clock and
   `now`, so clocks that disagree by a few seconds never let an old message match.
7. **When no message arrives**, the step fails (status `failed`, not `error`):
   `No SMS to 254700000001 containing "TX9F2K" arrived within 60s.` Its evidence lists the latest messages to that
   number, so a receipt with the wrong text is easy to spot. An inbox that cannot be reached or refuses the token
   stops the step with `error` and a plain message.
8. **Long waits stay durable** (build plan 9.4). In Temporal mode, a wait longer than 30 seconds becomes short checks
   with workflow timers between them, like retries with a delay (ADR 0017): built in 9.4 as a 5-second check, then a
   10-second timer, with the wait's deadline and the messages already matched kept in the run's state. The step's start carries over, so a
   30-minute wait holds no worker and a worker restart during it changes nothing. SMS steps run on the
   `chainwright-telco` queue.
9. **Real providers later.** The adapter reads the inbox through an interface chosen by `sms.protocol` (only
   `telco-sim` now). Reading a real provider's delivery log is possible later, and needs a slice of its own.

## Note: changed in build plan 9.3

The first version counted only messages that arrived after the SMS step started. A live run showed the flaw: the
step that causes an SMS (a cash-out, a request for a one-time PIN) runs before the SMS step, and the system under test
usually sends the SMS during that earlier step, so the message the flow waits for was ignored. The window now starts
with the run, which still keeps out every message from earlier runs, and messages already matched in the run are
skipped. In Temporal mode the matched messages are kept in the run's state (`memory.sms.taken`, build plan 9.4), so they carry from one activity to the next.

## Consequences

- The reference cash-out flow can wait for its receipt once Demo Money sends it through Telco Sim (slice 9.5).
- The system under test must be configurable to use a test SMSC or SMS API, which test environments usually are.
- Telco Sim forgets messages when it restarts, and keeps message text (which can hold one-time PINs) in memory only.
  Its inbox needs the token, and Compose publishes its ports on `127.0.0.1` only.
- SMS steps do not test the operator network, handsets, or the provider's own delivery.
- Telco Sim does not yet send messages to the system under test (mobile-originated SMS, such as a customer texting a
  keyword). That can come later on the same SMPP binds.

## Alternatives considered

- **A provider sandbox (Africa's Talking, Twilio test credentials):** real provider behaviour, but every run depends on
  a third party, and sandboxes do not always expose what was sent.
- **A GSM modem or a phone that forwards SMS:** tests the whole path, but needs hardware and SIM cards. Left for a later
  device-based channel.
- **The `smpp` npm package:** saves writing the codec, but it is a 2022 release candidate. The subset needed is small.
- **Matching by time alone, without the clock correction:** simpler, but two machines' clocks can differ by seconds,
  which is enough to match an earlier run's receipt.
