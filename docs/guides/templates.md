# Process templates: `cw new`

A process template is a ready-made flow for a common mobile money process, such as an agent cash-out, with
**named parameters** where your system differs: the numbers, amounts and menu choices. `cw new` fills them in
and writes a flow you can validate and run. ([ADR 0049](../adr/0049-process-templates.md))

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

## Templates in Chainwright

| Name | What it tests |
|---|---|
| `cash-out` | A customer withdraws cash at an agent over USSD: the USSD screens, the transactions API, the wallet balance, the receipt SMS and the agent portal, then reverses the withdrawal |

The environment a template's flow needs (API address, database connection, `ussd:`, `sms:`, secrets) is listed
in the comment at the top of the template and of the flow it writes.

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
