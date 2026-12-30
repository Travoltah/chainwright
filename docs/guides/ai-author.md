# AI Author: from plain English to runnable steps

Testers can write a step as a sentence:

```yaml
- id: portal
  channel: web
  intent: >
    Log in to the agent portal as ${env.portalUser}, open Transaction history
    and confirm ${dial.txnRef} shows status Completed.
```

The **Author** turns that intent into the exact channel details the engine runs (web actions, an API
request, a SQL query, ...). It uses Claude, checks every proposal with the same validation as hand-written
steps, and shows you the result before anything is saved.

```bash
cw author flows/payments/cash-out.flow.yaml --env-file env/staging.yaml --page /login
```

```
Author: Agent cash-out, end to end (flows/payments/cash-out.flow.yaml) with claude-opus-5-5

✓ portal [Web] compiled confidence 0.82
    actions:
      - goto: /login
      - fill: { target: { label: Username }, value: "${env.portalUser}" }
      - fill: { target: { label: Password }, value: "${secrets.portal_password}" }
      - click: { role: button, name: Log in }
      ...
    Note: Introduced secrets.portal_password for the portal login.

1 compiled, 0 need information, 0 failed
This is a proposal. Run again with --write to save it to the file.
```

## 1. Give it access to Claude

Set an API key from the Claude Console, or log in with the Anthropic CLI:

```bash
export ANTHROPIC_API_KEY=sk-ant-...        # PowerShell: $env:ANTHROPIC_API_KEY = "sk-ant-..."
# or
ant auth login
```

Without credentials, `cw author` stops with "No Claude API credentials found" and changes nothing.

## 2. Choose what to compile

| Command | Compiles |
|---|---|
| `cw author file.flow.yaml` | Every step that has an `intent` but no channel details yet |
| `cw author file.flow.yaml --step portal` | Only `portal` (repeat `--step` for more). Also recompiles a step that already has details |

Steps are compiled in run order, so a step can use values that earlier compiled steps save.

## 3. Ground it in the real system

Without grounding, the Author has to guess element names and endpoints, and it says so with a confidence
below 0.6. Give it the real thing whenever you can:

| Option | For | What it does |
|---|---|---|
| `--page /login` (or a full URL) | Web steps | Opens the page (with the `web:` settings from `--env-file`) and gives the Author its accessibility tree: the roles and names a person sees, such as `button "Log in"` and `textbox "Username"` |
| `--explore` | Web steps after the first page | Runs the flow's earlier steps for real, in one browser, and gives each web step the page it starts on (see below) |
| `--figma <link>` | Web steps for pages not built yet | Reads the Figma prototype and gives the Author an outline of its screens: their texts, components such as `Text field`, and what each linked button does (see below) |
| `--spec openapi.yaml` | API steps | Gives the Author your API definition (up to 400,000 characters; pass a smaller file with just the endpoints the flow uses if yours is bigger) |
| `--explore` with a `mobile:` section | Mobile steps | Runs the flow's earlier steps for real, opening the app through Appium when no earlier step did, and gives each mobile step the screen it starts on: one line per element, such as `button "Log in" (testId login)` or `textbox "Agent ID"`, so it uses the roles, names, hints and test ids the app really has ([Mobile steps](mobile.md#writing-mobile-steps-with-the-author)) |
| `--explore` with a `ussd:` section | USSD steps | Dials the USSD code once (the step's `session`, or `ussd.serviceCode`) and gives the Author the first screen, so it chooses the right menu numbers. Nothing is replied; the session is left open, as when a person dials and hangs up |
| `--env-file env/qa.yaml` | All steps | Tells the Author which `env.` names exist, and the `data.` columns your environment provides |

The Author also knows your flow's context values, the dataset's columns, what each earlier step saves, and the
environment's USSD service code and phone number, so USSD steps leave them out when the environment has them.

### Writing tests from a Figma design

When the page is still a design, point the Author at it. Copy the link from Figma (**Share**, **Copy link**, or the
link to one frame to start there) and give it a personal access token with **File content: read** access, made in
Figma under **Settings**, **Security**. The token is a secret: put it in `CW_SECRET_FIGMA_TOKEN`, never on the
command line.

```bash
export CW_SECRET_FIGMA_TOKEN=...            # from your secret manager
cw author flows/payments/cash-out.flow.yaml --figma "https://www.figma.com/design/AbCd1234/Agent-portal?node-id=1-2"
```

The Author sees each screen in the order the prototype's links reach it, for example:

```text
Screen "Sign in" (start)
  - text "Agent sign-in"
  - component "Text field" named "Agent ID"
    - text "Agent ID"
  - "Log in" (component "Button/Primary"): on click goes to screen "Home"
```

It uses the texts as the names people see (`{ role: button, name: Log in }`, `{ label: Agent ID }`) and keeps its
confidence below 0.8, because the built page may name things differently. Run the test against the page once it
exists, or author again with `--explore`; with both `--figma` and `--page`, the real page wins. Hidden layers,
shapes and styles are not sent. See [ADR 0058](../adr/0058-figma-grounding.md).

### Exploring a flow that visits several pages

`--page` shows the Author one page. In a flow that logs in, opens a menu and fills a form, use `--explore`:

```bash
cw author flows/portal/send-money.flow.yaml --env-file env/qa.yaml --page /login --explore
```

Before each web step, the explorer runs every earlier step it has not run yet (any channel, with the first data
row) in one browser session, then shows the Author the page the browser is on. Steps the Author has just written
run too, so each page is the one the flow really reaches ([ADR 0039](../adr/0039-author-explorer.md)). Before any
page is open (the first web step), `--page` grounds it; without `--page`, the explorer shows the start page,
`web.baseUrl` (slice 7.1b). Each web step's result says which page it was written against:

```text
✓ open_transfer [Web] compiled confidence 0.92
    actions: ...
    Page: Written against https://portal.qa.example/home after running login.
```

- **Steps run for real** against the environment in `--env-file`, with secrets from `CW_SECRET_*`. Anything they
  create stays; cleanup steps are not run. Use a test environment.
- Exploring stops at the first step that cannot run yet (it needs information or failed to compile) or does not
  pass; later web steps say so and use the `--page` page, or none.
- Secret values are masked as `••••` in the page before the Author sees it, including in the page's address.

In the studio, tick **Explore the real pages** in the plain-English editor; the API runs the earlier steps with the
chosen environment ([studio guide](studio.md#writing-tests-in-plain-english), [ADR 0040](../adr/0040-studio-explores-in-the-api.md)).

## 4. Review, then save

- Without `--write`, `cw author` only shows the proposal.
- With `--write`, accepted steps are written into the file. Your `id`, `channel`, `name` and `intent` stay
  exactly as you wrote them; your own `extract` and `assert` entries are kept, and the Author may add to them.
  Comments elsewhere in the file are kept.
- Each compiled step gets a comment, so the change is obvious in code review:

  ```yaml
  # Compiled from the intent by Chainwright Author (claude-opus-5-5) on 2026-11-25, confidence 0.82.
  # Review it before relying on it.
  - id: portal
  ```

- Review with `git diff`, run the flow, and commit. Compiling a step again replaces the comment.

## In the studio

The studio's plain-English editor uses the same Author through the LLM gateway: write each step as a sentence,
choose its channel, and select **Ask the Author to write the steps**. Answer a question in the box under it; the
answer is added to the sentence and the Author tries again. Nothing is saved until you select **Save** (see the
[studio guide](studio.md#writing-tests-in-plain-english)).

## What the Author does when it is unsure

- **It asks instead of guessing.** If the intent leaves out something it cannot infer (which fee, which
  account, which page), the step is reported as "needs information" with its questions. Add the answer to the
  intent and run `cw author` again.
- **It corrects its own mistakes once.** If a proposal fails validation (an unknown role, a value that does not
  exist yet, a missing query parameter), the errors go back to Claude for one corrected attempt. If that also
  fails, the step is reported as failed with the errors, and the file is not changed.
- **It never writes secrets.** Passwords, PINs and tokens are always `${secrets.name}`. If it needs a secret
  that is not yet used in the flow, it introduces a name and tells you in the note, so you can create
  `CW_SECRET_<NAME>`.

## Options

| Option | Meaning |
|---|---|
| `--write` | Save accepted steps into the file |
| `--step <id>` | Compile only this step (repeatable) |
| `--env-file <file>` | Environment file: `env:` names, `databases:` connection names (so database steps name the right `connection:`), `data:` defaults and `web:` settings for `--page` |
| `--page <url or /path>` | Ground web steps in the real page |
| `--explore` | Run the earlier steps for real to ground each web step in the page it starts on, and each mobile step in the app screen it starts on |
| `--spec <file>` | Ground API steps in an API definition |
| `--figma <link>` | Ground web steps in a Figma prototype; reads the token from `CW_SECRET_FIGMA_TOKEN` |
| `--gateway <url>` | Send every request through the [LLM gateway](../operations/llm-gateway.md); it chooses the model. Needs `CW_GATEWAY_TOKEN`, not a provider key |
| `--api-key-env <NAME>` | With `--provider openai-compatible`: the environment variable holding the key (default `OPENAI_API_KEY`), e.g. `NVIDIA_API_KEY` |
| `--project <slug>` | With `--gateway`: the project the calls count against, for its token budget and the audit log |
| `--provider <name>` | `claude` (default) or `openai-compatible`. See [Other models](#other-models) |
| `--base-url <url>` | API root of an OpenAI-compatible server, e.g. `http://localhost:11434/v1`. Only with `--provider openai-compatible` |
| `--model <id>` | Model, default `claude-opus-5-5` for Claude. Required for `openai-compatible` |
| `--effort <level>` | `low`, `medium`, `high` (default), `xhigh` or `max`. Higher thinks harder and costs more. Claude only |
| `--json` | Print the results as JSON |

Exit codes: `0` all compiled (or nothing to compile), `1` a step failed, `2` usage error, `3` a step needs information.

## How it works

- One request per step through the Claude Messages API, with structured JSON output: a status, the step as
  YAML, questions, a note and a confidence.
- The fixed instructions and format reference are cached between steps to reduce cost.
- Server-side refusal fallback is enabled: if a safety filter declines a request, the API retries it on a
  fallback model instead of failing. A request that is still declined is reported as a failed step.
- Every proposal is merged into the flow and validated as a whole file, exactly like `cw validate`, before it
  is accepted.

See [ADR 0015](../adr/0015-ai-author.md) for the design decisions and the
[security model](../security/security-model.md#ai-author) for what is sent to the model.

## Other models

The Author can use any server that speaks the OpenAI Chat Completions API: OpenAI itself, or a model you run
yourself with vLLM, Ollama or LM Studio. Nothing then goes to Anthropic.

```bash
# A local Ollama server; no key needed
cw author flows/login.flow.yaml --provider openai-compatible --base-url http://localhost:11434/v1 --model qwen3

# OpenAI
export OPENAI_API_KEY=sk-...
cw author flows/login.flow.yaml --provider openai-compatible --base-url https://api.openai.com/v1 --model gpt-5

# NVIDIA's free hosted Nemotron 3.5 Super (key from build.nvidia.com)
export NVIDIA_API_KEY=nvapi-...
cw author flows/login.flow.yaml --provider openai-compatible --base-url https://integrate.api.nvidia.com/v1 \
  --model nvidia/nemotron-3.5-super-vl-120b-a12b --api-key-env NVIDIA_API_KEY
```

`--api-key-env` names the variable that holds the key when it is not `OPENAI_API_KEY`. The Author asks for a
strict JSON Schema; when a server does not accept one, it asks for a plain JSON object with the schema in the
prompt instead, and checks the answer either way. Refusal fallback, prompt caching and `--effort` are Claude features and do not apply. Smaller models get
more steps wrong; every proposal is still validated before it is accepted, so the cost is failed steps, not
broken files.

All AI calls go through `packages/llm` ([ADR 0020](../adr/0020-llm-interface.md)).

## Through the LLM gateway

When your team runs the [LLM gateway](../operations/llm-gateway.md), you need only its token, not a provider key:

```bash
export CW_GATEWAY_TOKEN=...
cw author flows/login.flow.yaml --gateway http://localhost:8090
```

The gateway chooses the provider and model for the Author (its `author` route), so `--provider`, `--model` and
`--base-url` cannot be combined with `--gateway`. The saved comment names the model that answered.

The gateway also replaces personal data (phone numbers, emails, ID and account numbers, names) with
placeholders before the model sees the request, and puts the values back into the steps it returns. Use
`--gateway` when flows, pages or API definitions may contain real customer data; direct calls are not redacted.

Add `--project <slug>` so the calls count against your project's token budget. When the budget is used up,
`cw author` stops with a "Budget reached" message that says when it resets and which gateway setting raises
it. If your team gave you a project token, set it as `CW_GATEWAY_TOKEN`; the project then comes with it.

## Costs

Each step costs one request (two if it needs a correction). Grounding adds the page snapshot or API definition
to the request, so large specs cost more; pass only the endpoints a flow uses. A green `cw run` never calls
Claude.
