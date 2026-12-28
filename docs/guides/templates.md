# Process templates: `cw new` and the studio

A process template is a ready-made flow for a common mobile money process, such as an agent cash-out, with
**named parameters** where your system differs: the numbers, amounts and menu choices. `cw new` fills them in
and writes a flow you can validate and run; in the studio, **New from a template** does the same with a form.
([ADR 0049](../adr/0049-process-templates.md), [ADR 0050](../adr/0050-templates-in-the-studio.md))

## Make a flow from a template

```bash
cw new                                    # list the templates
cw new --template cash-out --set msisdn=254700000009 --set agent=40299 --set amount=750
cw validate cash-out.flow.yaml
```

In a terminal, `cw new --template cash-out` asks for each value you did not give with `--set`; press Enter to
keep the default shown in brackets. Elsewhere (CI, a pipe) it does not ask: it names each value still missing and
exits with code `2`.

| Option | Meaning |
|---|---|
| `--template <name>` | The template; without it, `cw new` lists them |
| `--set <name=value>` | A parameter's value; repeat it for each |
| `--out <file>` | Where to write the flow, ending in `.flow.yaml` (default `<name>.flow.yaml`) |
| `--force` | Replace the file if it exists; without it, `cw new` will not overwrite |
| `--templates <folder>` | Also look in this folder, before Chainwright's own templates |

The flow it writes starts with a comment saying which template it came from. Read it through: a template's
defaults (the USSD code, the menu choice, the receipt text) are guesses about your system. Steps written in plain
English only (an `intent` and no details) are listed after writing; have the [AI Author](ai-author.md) write
them with `cw author <file> --write` before running.

## In the studio

On a project's **Tests** page, **New from a template** (Authors, Admins and Owners) lists the templates: the
project's own first, marked **This project**, then Chainwright's. Choose one to get a form with a field for each
parameter: defaults are filled in, a parameter with choices is a drop-down, and fields marked **(needed)** have no
default. **Save as** is the file in the project folder (`<template>.flow.yaml` unless you change it).

**Make the test** writes the flow and opens it, with a note saying which template it came from; review it and run
it like any test. A missing or wrong value is shown next to its field, and an existing file is never replaced.
For a project linked to GitHub, the test is saved as a pull request, as with the editors, and the editor opens
with it.

A project's own templates are the `*.template.yaml` files in the `templates` folder of its flows folder (or of
its repository folder): for example `flows/templates/agent-float.template.yaml`. One with the same name as a
Chainwright template is used instead of it. Templates with mistakes are listed at the bottom of the page with what
is wrong. The same templates are in the API: `GET /v1/projects/<project>/templates` and
`POST /v1/projects/<project>/templates/<name>/flow` (see the [API guide](api.md#5-list-the-flows)).

## Templates in Chainwright

| Name | What it tests |
|---|---|
| [`cash-out`](#cash-out) | A customer withdraws cash at an agent over USSD |
| [`p2p-transfer`](#p2p-transfer) | A customer sends money to another customer over USSD |
| [`airtime-top-up`](#airtime-top-up) | A customer buys airtime for another number over USSD |
| [`loan-disbursement`](#loan-disbursement) | A customer takes a mobile loan over USSD |
| [`sim-swap-check`](#sim-swap-check) | Sending money is refused right after a SIM swap |
| [`kyc-upgrade`](#kyc-upgrade) | An officer upgrades a customer's KYC level in the back office |

The defaults of the first three match [Demo Money](demo.md#what-demo-money-has), so those flows pass against it as
they are. Demo Money has no loans, SIM swap checks or KYC levels, so for the last three, and for your own system,
give the values that differ with `--set`: the menu choices, the texts on the screens and in the SMS, the API paths
and the queries. Every template makes a valid flow from its defaults.

The payment templates use the same environment names: `env.coreApi` (the system's API), a database connection named `core`,
the `ussd:` and `sms:` sections, `web.baseUrl` (cash-out's agent portal), and the secrets `pin` (the customer's
PIN), `core_api_token` and `agent_password` (cash-out only). [`examples/demo/env/templates.yaml`](../../examples/demo/env/templates.yaml)
sets them for Demo Money:

```bash
cw new --template p2p-transfer --set msisdn=254700000001 --set recipient=254700000002
CW_SECRET_PIN=1357 CW_SECRET_CORE_API_TOKEN=... CW_SECRET_DEMO_MONEY_READER_PASSWORD=... CW_SECRET_TELCO_SIM_TOKEN=... \
  cw run p2p-transfer.flow.yaml --env-file examples/demo/env/templates.yaml
```

The checks that compare amounts in an SMS look for the plain number (`KES 500`): for amounts of 1,000 and more,
where a system writes `KES 1,500`, change the step's `contains:` text.

### cash-out

The customer dials the USSD code, withdraws at an agent and confirms with their PIN. The flow then checks:

- the final USSD screen (`successText`) and the reference on it;
- the transaction in the API (`transactionsPath` + the reference): `state: COMPLETED` and the amount;
- the wallet balance (`balanceQuery`): down by the amount plus `fee`;
- the receipt SMS: it carries the reference and the amount;
- the agent portal: the agent logs in (`portalLogin`), opens `historyLink`, and the transaction shows `completedText`.

Afterwards it reverses the withdrawal (`reversalsPath`). Give `msisdn` and `agent`; the defaults are `amount` 500,
`fee` 10, `currency` KES, `ussdCode` `*123#` and `withdrawChoice` 2. Agent portals differ the most: when yours is
not like Demo Money's, keep the portal step's intent, delete its actions, and let the [AI Author](ai-author.md)
write them.

### p2p-transfer

The sender dials the USSD code, sends money to `recipient` and confirms with their PIN. The flow then checks:

- the final USSD screen and the transaction in the API;
- the sender's balance: down by the amount plus `fee`;
- the recipient's balance: up by the amount;
- the sender's receipt SMS, and the recipient's SMS (`receivedText`).

Afterwards it reverses the transfer. Give `msisdn` and `recipient`; the defaults are `amount` 300, `fee` 5 and
`sendChoice` 4.

### airtime-top-up

The customer dials the USSD code, chooses airtime (`airtimeChoice`) for another number (`otherNumberChoice`),
gives `phone` and the amount, and confirms with their PIN. The flow then checks:

- the final USSD screen and the transaction in the API;
- the wallet balance: down by the amount plus `fee` (default 0);
- the receipt SMS: it names `phone`.

Afterwards it reverses the purchase. Give `msisdn` and `phone`; the defaults are `amount` 100, `airtimeChoice` 5 and
`otherNumberChoice` 2.

### loan-disbursement

The customer dials the USSD code, chooses a loan (`loanChoice`), gives the amount and confirms with their PIN. The
flow then checks:

- the final USSD screen (`successText`) and the loan reference on it;
- the loan in the API (`loansPath` + the reference): its state is `disbursedState` and the amount is right;
- the wallet balance: up by the amount less `fee` (default 0, for systems that charge the fee on repayment);
- the SMS: it carries the reference and the amount.

Afterwards it cancels the loan (`cancelPath`). Give `msisdn`; the defaults are `amount` 1000, `loanChoice` 6,
`successText` "Loan approved" and `disbursedState` DISBURSED. It uses the same environment names as the payment
templates.

### sim-swap-check

Before the test, a SIM swap is recorded for the customer's number with a POST to `env.telcoApi` + `simSwapPath`
(the secret `telco_api_token` authorises it). The customer then dials the USSD code and tries to send money to
`recipient`. The flow checks:

- the final USSD screen says the transfer is refused (`blockedText`);
- the wallet balance has not changed;
- the customer gets an SMS warning (`alertText`).

Afterwards it clears the swap with a DELETE to `simSwapPath` + `/` + the number. Give `msisdn` and `recipient`. Test
systems record SIM swaps in different ways: when yours has no API for it, replace the `swap` and `clear_swap` steps
with database steps, or with whatever your telco test environment offers.

### kyc-upgrade

Before the test, the flow notes the customer's KYC level with `levelQuery` (it must return the level as `level`).
An officer (`officer`, with the secret `officer_password`) then logs in to the back office (`portalLogin`), searches
for the customer (`searchLabel`), sets the level (`levelLabel`) to `level` and saves (`savedText`). The flow checks:

- the customer in the API (`customersPath` + the number): the field `levelField` holds the new level;
- the level in the database;
- the customer's SMS (`upgradedText`).

Afterwards it puts the old level back with a POST to `kycPath`. Give `msisdn` and `officer`; the default `level` is
FULL. It uses `env.coreApi`, the `core` connection, the `sms:` section, `web.baseUrl` and the secret
`core_api_token`. Back offices differ the most: when yours is not like this one, keep the `approve` step's intent,
delete its actions, and let the [AI Author](ai-author.md) write them.

## Writing your own

A template is a flow file named `<name>.template.yaml` with a `template:` section first. Placeholders
`{{parameter}}` go anywhere in the flow's text; quote a value that starts with one (`"{{amount}}"`).

```yaml
template:
  name: top-up                 # the same as the file name, top-up.template.yaml
  title: Airtime top-up
  description: A customer buys airtime for their own number.
  parameters:
    - name: msisdn
      description: The customer's phone number
      example: "254700000001"   # shown when asking; used to check the template
    - name: amount
      description: How much airtime
      type: number              # text (default) or number
      default: 50               # used when no value is given
    - name: network
      description: The mobile network
      default: Safaricom
      choices: [Safaricom, Airtel]

flow: Top up {{amount}} on {{network}}
id: airtime.top-up
context:
  msisdn: "{{msisdn}}"
  amount: "{{amount}}"          # a number parameter alone in a value is written as a number: amount: 75
steps:
  - id: buy
    channel: api
    request: { url: "${env.core}/topups", method: POST, body: { msisdn: "${msisdn}", amount: "${amount}" } }
    assert: { status: 201 }
```

Every parameter needs a `default` or an `example`. `cw new` checks a template before using it: the name matches
the file, every placeholder is listed and every listed parameter is used, and the flow made from the defaults and
examples is valid. `{{...}}` is filled in when the flow is made; `${...}` is left for the run.

Keep a team's templates in a folder in your tests repository and pass it with `--templates`. A template there with
the same name as one of Chainwright's is used instead of it.
