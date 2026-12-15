# 0044: The USSD runner plays the network's part over the CON/END HTTP callback

- Status: Accepted
- Date: 2026-12-14

## Context

USSD is how most mobile-money customers start a payment: they dial `*123#`, read a menu, and reply. The flow format
has had `ussd` steps since 0.1 (`session`, `inputs`, `expect.finalScreen`), and the reference cash-out flow starts
with one, but nothing could run them (build plan M8).

A real USSD session passes through the phone, the mobile network and a USSD gateway (an aggregator such as Africa's
Talking, or the operator's own gateway) before it reaches the USSD application, the part of the system under test
that draws the menus. Tests need to reach that application without a phone or a SIM card, quickly, and the same way
on a laptop, in CI and in a worker.

Most aggregators call the USSD application the same way: an HTTP `POST` per screen, carrying the session id, the
phone number, the dialled code, and every reply so far joined by `*`. The application answers with text starting with
`CON` (show this screen and wait for a reply) or `END` (show this and close the session). Africa's Talking documents
this form, and many in-house gateways copy it.

## Decision

1. **The USSD runner plays the network and gateway.** For a `ussd` step it opens a session with the USSD
   application, sends the step's `inputs` one at a time, and reads each screen. It plays both the person dialling
   and the gateway; it does not test the gateway itself.

2. **First protocol: `callback`, the CON/END HTTP callback.** Each request is a `POST` with the form fields
   `sessionId`, `serviceCode`, `phoneNumber`, `networkCode` (only when set) and `text`. `text` is empty when
   dialling; after each reply it holds every reply so far, joined by `*`. An answer starting with `CON ` is a screen
   that waits for a reply; `END ` closes the session. Any other answer, or a status other than 2xx, stops the step
   with an error that quotes what came back. Other protocols (JSON gateways, per-reply protocols, XML) plug in behind
   a protocol interface in the adapter, chosen with `protocol:`. Only `callback` is built now.

3. **Environment files get a `ussd:` section:**

   ```yaml
   ussd:
     url: http://demo-money:8070/ussd   # the USSD application's callback address (required)
     protocol: callback                 # default
     serviceCode: "*123#"               # used when a step's session is not set
     msisdn: "254700000001"             # the phone number, when the step does not name one
     networkCode: "63902"               # optional, sent as networkCode
     screenTimeout: 10s                 # the longest wait for one screen (default 10s)
   ```

   Like `web:`, this section holds no secrets. Authentication to the USSD application (where the gateway signs or
   names itself) is left for when a protocol needs it.

4. **Step fields.** `session` is the code to dial, for example `"*123#"`; without it, `ussd.serviceCode` is used.
   A new optional `msisdn` names the phone number, usually `${data.msisdn}`; without it, `ussd.msisdn` is used. If
   neither is set, the step stops with a message saying where to add one. `inputs` are the replies, in order.
   `expect.finalScreen` stays a shorthand for an assertion on `finalScreen`.

5. **Outputs** (what `extract` and `assert` read):

   | Output | Meaning |
   |---|---|
   | `screens` | Each screen in order: `{ reply, screen }`, where `reply` is what was sent before it (empty for the first) |
   | `finalScreen` | The last screen's text, without `CON`/`END` |
   | `ended` | `true` when the application closed the session (`END`), `false` when it was still waiting |
   | `sessionId` | The session id Chainwright made up, unique per attempt |
   | `durationMs` | How long the session took |

   Regex extraction reads `finalScreen`.

6. **Sessions that end early or stay open.** If the application answers `END` before every reply is sent, the step
   fails: `The session ended after reply 2 of 4. Last screen: "Wrong PIN. Try again later."` Most of the time that
   is what a test wants to find. If every reply is sent and the session is still open, the step ends there with
   `ended: false`, like a person who walks away, and the checks decide. Chainwright sends nothing more.

7. **Time limits.** `ussd.screenTimeout` limits each screen, as networks give the application only a few seconds.
   The step's `timeout` limits the whole session. Both stop the step with a message naming the reply that was
   waiting.

8. **Secrets and evidence.** Replies such as `${secrets.pin}` are sent as they are but masked in screens, the
   transcript and reports, like every secret. Each step keeps a transcript as evidence (`dial *123#`, the screen,
   `reply 2`, the next screen, and so on).

9. **Where it runs.** On the `chainwright-telco` queue in Temporal mode (ADR 0017), in-process for the CLI and the
   API's in-process mode. Each attempt is a new session with a new id, so retries never continue an old session.

10. **Validation.** A reply containing `*` gets a warning, because the `callback` protocol cannot tell it from two
    replies. A run without a `ussd:` section in its environment stops before the step with a message saying what
    to add.

## Consequences

- The cash-out flow's first step can run against any USSD application that speaks the callback form, including
  Demo Money once it has a menu (slice 8.3).
- Tests skip the real network, so they cannot catch problems in the gateway or the operator's network (session
  limits per operator, character sets on some handsets). Those need a device farm or a SIM-based tester, which is
  not planned.
- Codes with replies built in (`*123*2*500#`) are sent as `serviceCode` as written; gateways that split them into
  `text` are not imitated yet.
- New protocols and gateway authentication need their own slices when a customer needs them.

## Alternatives considered

- **Dial through a real phone or a GSM modem** (AT commands): tests the whole path, but needs hardware and SIM cards,
  and is slow and costly per run. Left for a later device-based channel.
- **Test through an aggregator's sandbox:** real gateway behaviour, but every run depends on a third party and its
  quotas, and the sandbox must reach the system under test.
- **A separate USSD simulator service that the CLI and workers call:** one more thing to run, with no benefit while
  the runner can speak the protocol itself. A simulator page, where a person dials by hand, can come later on top of
  the same adapter.
