# Testing

## Run the tests

```bash
npm test
```

This builds every package with `tsc -b` and runs all `*.test.js` files under `packages/*/dist` and
`apps/*/dist` with Node's built-in test runner (`node:test`). No extra test framework is needed.

Run one package's tests after a build:

```bash
npm run build
node --test "packages/engine/dist/**/*.test.js"
```

## Where tests live

Next to the code, as `*.test.ts`:

| File | Covers |
|---|---|
| `packages/flow-schema/src/expression.test.ts` | Template finding, expression parsing and arithmetic, numeric text, durations |
| `packages/flow-schema/src/parse.test.ts` | Valid flows, YAML errors with lines, unknown channels and keys, duplicate ids, references, plain-text secrets |
| `packages/engine/src/assert.test.ts` | Assertion matchers, extraction, paths, masking |
| `packages/engine/src/runner.test.ts` | End-to-end runs against a local HTTP server: chaining, failures and cleanup, masking, incomplete runs, retries, timeouts, JUnit |
| `apps/cli/src/main.test.ts` | Help, validation of the repo examples, error output, runs with env files and secrets, exit codes |

## Writing tests

- Prefer real behaviour over mocks: engine tests start a local HTTP server on a random port.
- Never call the internet from tests. `examples/flows/public-api-smoke.flow.yaml` is for manual demos only.
- Cover the user-facing message, not just the status, because messages are part of the product.
- Every bug fix gets a test that fails without the fix.

## CI

`.github/workflows/ci.yml` runs `npm ci`, `npm test`, `npm run validate:examples` and `npm run compose:check`
on every push to `main` and every pull request.
