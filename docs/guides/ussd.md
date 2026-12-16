# USSD steps

A `ussd` step dials a USSD code, sends replies, and checks the screens that come back, the way a customer uses a
menu such as `*123#` on a basic phone. Chainwright plays the mobile network's part: it talks straight to the USSD
application in the system under test, so no phone or SIM card is needed ([ADR 0044](../adr/0044-ussd-runner.md)).

USSD steps run with `cw run`, and in runs started through the API, from schedules and from the studio, where
environments take the same `ussd:` section (the studio's environment form has it in its YAML box). In the
orchestrator they run on workers that serve the `telco` queue (`CW_WORKER_QUEUES`; every queue by default). The
studio's run page shows each session as a conversation. The [AI Author](ai-author.md) writes USSD steps from plain
English; with exploring on, it dials the code first to read the real menu.
To try one, Demo Money has a USSD menu at `*123#`: see [the demo](demo.md#2-run-the-cash-out-flow), whose cash-out flow starts with a USSD step.

## A step

```yaml
- id: dial
  name: Withdraw 500 at agent 40211 over USSD
  channel: ussd
  session: "*123#"                 # the code to dial (default: ussd.serviceCode)
  msisdn: "${data.msisdn}"         # the phone number dialling (default: ussd.msisdn)
  inputs: ["2", "40211", "500", "${secrets.pin}"]
  expect: { finalScreen: "contains:Transaction successful" }
  extract: { txnRef: "regex:Ref[: ]+(\\w+)" }
```

Chainwright dials, reads the first screen, sends `2`, reads the next screen, and so on until every reply is sent.

| Output | Meaning |
|---|---|
| `screens` | Each screen in order, as `{ reply, screen }`; `reply` is what was sent before it (empty for the first) |
| `finalScreen` | The last screen's text |
| `ended` | `true` when the application closed the session, `false` when it was still waiting for a reply |
| `sessionId` | The session id Chainwright made up for this attempt |
| `durationMs` | How long the session took |

Regex extraction reads `finalScreen`. Check any screen with `assert`, for example
`"screens[1].screen": "contains:Enter agent number"`.

## The environment

Add a `ussd:` section to the environment file:

```yaml
ussd:
  url: http://ussd.test.internal/ussd   # the USSD application's callback address (required)
  serviceCode: "*123#"                  # dialled when a step has no session
  msisdn: "254700000001"                # the phone number, when a step has no msisdn
  networkCode: "63902"                  # optional; sent as networkCode
  screenTimeout: 10s                    # the longest wait for one screen (default 10s)
  protocol: callback                    # the only protocol today (default)
```

## How Chainwright talks to the application

The `callback` protocol is the one Africa's Talking and many in-house gateways use. For every screen, Chainwright
sends a form `POST` to `ussd.url` with:

| Field | Value |
|---|---|
| `sessionId` | The same for the whole session, new for every attempt |
| `serviceCode` | The code dialled, such as `*123#` |
| `phoneNumber` | The step's `msisdn`, or `ussd.msisdn` |
| `networkCode` | `ussd.networkCode`, only when set |
| `text` | Every reply so far, joined by `*`; empty when dialling |

The application answers with plain text: `CON <screen>` to show a screen and wait for a reply, or `END <screen>`
to show a last screen and close the session.

## When things go wrong

| Message | What it means |
|---|---|
| `The session ended after reply 2 of 4. Last screen: "Wrong PIN. Try again later."` | The application closed the session before every reply was sent. The step fails. |
| `No screen came back within 10s after reply 3 of 4 (ussd.screenTimeout).` | The application was too slow. Real networks give it only a few seconds. |
| `The USSD application answered 500 …` | The application returned an error status. |
| `… does not start with CON or END, so it is not a USSD screen` | `ussd.url` probably points at the wrong address. |
| `USSD steps need a ussd: section in the environment …` | Add the section above to the environment file. |
| `Reply 2 contains "*"` (a validation warning) | Gateways join replies with `*`, so the application would read it as two replies. |

If every reply is sent and the application is still waiting, the step ends there with `ended: false`, like a person
who walks away, and your checks decide whether it passed.

Replies from secrets, such as `${secrets.pin}`, are masked as `••••` in the screens, the transcript and reports.
Every step keeps a transcript of the session as evidence (content type `text/x-ussd-session`). Runs stored by the
control plane keep it inline rather than as a file in evidence storage, because it is a few short screens and the
run page draws it as a conversation.
