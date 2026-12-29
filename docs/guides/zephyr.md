# Results in Zephyr Scale

A project can send each finished run's results to Zephyr Scale, the test management app in Jira. Every run adds one
**test cycle** with an **execution** for each test that is mapped to a Zephyr Scale test case: **Pass**, **Fail**
(with the step that failed and why) or **Not Executed** (the test has plain-English steps that are not compiled
yet). The cycle and every execution link back to the run in the studio, where the steps, requests, responses and
screenshots are. How it works is in [ADR 0054](../adr/0054-zephyr-scale-results.md); it works like
[Results in TestRail](testrail.md).

You need:

1. a Zephyr Scale API access token;
2. the token on the server, as a secret;
3. your tests mapped to test cases;
4. the project linked to Zephyr Scale.

## 1. An API access token

In Jira, signed in as the account Chainwright should act as (a separate account such as `qa-bot@acme.example` makes
it clear which cycles Chainwright added), select your profile picture, then **Zephyr API keys** (or **Zephyr Scale
API Access Tokens**), and create a token. The account needs access to the project in Zephyr Scale. Treat the token
like a password.

## 2. Put the token on the server

The API reads the token from its secret store when it sends results; the database only ever holds the secret's
**name**, by default `zephyr_api_token`.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md#secrets-for-runs)):

```bash
printf '%s' 'the-api-token' > deploy/compose/secrets/zephyr_api_token
```

**Running the API yourself:** put the same file in the folder `CW_SECRETS_DIR` points at. Set `CW_STUDIO_URL` to
the studio's address as people reach it, so the results link to their run.

## 3. Map tests to test cases

A Zephyr Scale test case has a key such as **PAY-T12**. Say which test case a test covers in either of two ways:

- in the flow, with `requirement:` (the [flow format](../reference/flow-format.md)):

  ```yaml
  flow: Agent cash-out
  id: payments.cash-out
  requirement: Zephyr:PAY-T12
  ```

- or in the link, with `cases`, from a flow file or flow id to a test case, which keeps the flow's `requirement:`
  free for a Jira story: `"cases": { "payments.cash-out": "PAY-T12", "smoke/balance.flow.yaml": "PAY-T13" }`.

`cases` wins when both name a test case. Tests that are not mapped are not sent; a run with no mapped test sends
nothing.

## 4. Link the project

There is no form in the studio yet. An Admin links the project through the API (`$API` and `$AUTH` as in the
[API guide](api.md); [control plane](../architecture/control-plane.md#zephyr-scale-results-built-in-slice-153-adr-0054)):

```bash
curl -s -X PUT $API/v1/projects/payments/zephyr -H "$AUTH" -H 'content-type: application/json' \
  -d '{"projectKey": "PAY", "jiraSite": "https://acme.atlassian.net",
       "cases": {"payments.cash-out": "PAY-T12"}}'
```

| Field | Value |
|---|---|
| `projectKey` | The Jira project's key, such as `PAY`; Zephyr Scale must be on for it |
| `jiraSite` | Optional: your Jira site, so the run links to its test cycle |
| `apiUrl` | Optional: `https://eu.api.zephyrscale.smartbear.com/v2` for a site in the EU region (default: the US region's `https://api.zephyrscale.smartbear.com/v2`) |
| `tokenSecret` | The secret's name from step 2, `zephyr_api_token` unless you chose another |
| `cases` | Optional: flow files or ids and their test cases, as above |

Chainwright checks the token against the project before it saves. From then on, finished runs are sent; earlier
runs are not. Link again to change the mapping. `DELETE /v1/projects/payments/zephyr` unlinks; test cycles already
sent stay in Zephyr Scale.

## What gets sent

- **One test cycle per Chainwright run** that finishes *Passed*, *Failed* or *Incomplete*, however it started.
  Cancelled runs and runs that could not start are not sent.
- The cycle is named *Chainwright: payments on staging, 2026-12-29 09:05 UTC*. Its description counts the tests that
  passed and links to the run.
- Each mapped test case gets an execution with its status, the time it took and a comment: *Passed in Chainwright.*,
  *Failed in Chainwright at "The withdrawal is accepted": ...* or *Not run completely ...*, with the link. A test
  with a dataset is one execution, saying how many data rows passed.
- `GET /v1/runs/<id>` answers `zephyr` with the cycle's state (`sending`, `sent` or `failed`), its key, its link in
  Jira (when `jiraSite` is set) and why it is waiting or was given up. If Zephyr Scale is down, Chainwright keeps
  trying for a few hours. Each run is sent exactly once.

## When results do not arrive

| What you see | What to do |
|---|---|
| Linking says the secret is not set | Write the token to the secret file (step 2) and link again |
| `zephyr_auth` | The secret does not hold a current token; create a new one |
| `zephyr_not_found` | Check the project key and that Zephyr Scale is on for the project; for an EU site, set `apiUrl` |
| `zephyr.state` is `failed` with *Test case 'PAY-T12' was not found* | A mapped test case does not exist in the project; fix the mapping |
| `zephyr` is null | No test of the run is mapped to a test case, or the run finished before the project was linked |
