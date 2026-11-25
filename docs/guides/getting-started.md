# Getting started

This guide takes you from a fresh clone to running a real flow in about five minutes.

## 1. Install

You need Node.js 22 or later (24 recommended) and npm 10 or later.

```bash
git clone git@github.com:Travoltah/chainwright.git
cd chainwright
npm install
```

## 2. Build and test

```bash
npm test
```

This compiles every package (`tsc -b`) and runs the test suite. Everything should pass.

## 3. Validate the examples

```bash
npm run validate:examples
```

```
✓ examples/flows/payments/cash-out.flow.yaml
✓ examples/flows/public-api-smoke.flow.yaml

2 file(s) checked: 0 error(s), 0 warning(s)
```

## 4. Run a flow

The public API smoke test calls a free test API, so it needs internet access:

```bash
node apps/cli/dist/bin.js run examples/flows/public-api-smoke.flow.yaml --env-file examples/env/public.yaml
```

```
Running Public API smoke test (examples/flows/public-api-smoke.flow.yaml)
✓ create_post [API] Create a post 511 ms
✓ get_author [API] Read the author of the post 233 ms
✓ list_posts [API] List the author's posts and check there are some 108 ms

Run passed: 3 passed, 0 failed, 0 not compiled, 0 skipped in 0.9 s
```

The second step reads `${create_post.userId}`, a value the first step saved. That chaining is
what lets one flow follow a process across USSD, API, database, SMS and web.

To use `cw` as a command instead of `node apps/cli/dist/bin.js`, link it once:

```bash
npm link --workspace @chainwright/cli
cw --help
```

## 5. Try the cross-channel example

```bash
node apps/cli/dist/bin.js run examples/flows/payments/cash-out.flow.yaml
```

It stops at the first database step with `No database connection named "default"`, because this
example targets a real core-banking system you would describe in your own environment file. Its cleanup
step is skipped because the value it needs was never produced. The USSD, SMS and Web runners it also
needs are on the [roadmap](../roadmap.md).

## 6. Try a database flow

Start the local Postgres and run the database example. See [Database steps](databases.md#try-it-locally).

## Next steps

- [Write your own flow](writing-flows.md)
- Read the [flow format reference](../reference/flow-format.md)
- Add flows to your pipeline with the [CI guide](ci-integration.md)
- Start the infrastructure with the [Docker Compose guide](../operations/docker-compose.md)
