# Results in TestRail

A project can send each finished run's results to TestRail. Every run adds one TestRail test run with the tests
that are mapped to TestRail cases, and a result for each: **Passed**, **Failed** (with the step that failed and why)
or **Retest** (the test has plain-English steps that are not compiled yet). The test run and every result link back
to the run in the studio, where the steps, requests, responses and screenshots are. How it works is in
[ADR 0053](../adr/0053-testrail-results.md). Zephyr Scale and Xray work the same way: [Results in Zephyr Scale](zephyr.md), [Results in Xray](xray.md).

You need:

1. a TestRail account for Chainwright, and an API key for it;
2. the key on the server, as a secret;
3. your tests mapped to TestRail cases;
4. the project linked to TestRail.

## 1. An account and an API key

Use a TestRail account that can see the TestRail project and **add test runs and results**. A separate account such
as `qa-bot@acme.example` makes it clear in TestRail which runs Chainwright added.

An administrator must allow the API once: **Administration → Site Settings → API → Enable API**. Then, signed in as
the account, open **My Settings → API Keys**, add a key named `Chainwright` and copy it. Treat it like a password.

## 2. Put the key on the server

The API reads the key from its secret store when it sends results; the database only ever holds the secret's
**name**, by default `testrail_api_key`.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md#secrets-for-runs)):

```bash
printf '%s' 'the-api-key' > deploy/compose/secrets/testrail_api_key
```

**Running the API yourself:** put the same file in the folder `CW_SECRETS_DIR` points at. Set `CW_STUDIO_URL` to
the studio's address as people reach it, so the results link to their run.

## 3. Map tests to cases

A TestRail case has an id such as **C12**. Say which case a test covers in either of two ways:

- in the flow, with `requirement:` (the [flow format](../reference/flow-format.md)):

  ```yaml
  flow: Agent cash-out
  id: payments.cash-out
  requirement: TestRail:C12
  ```

- or in the link, with `cases`, from a flow file or flow id to a case, which keeps the flow's `requirement:` free for
  a Jira story: `"cases": { "payments.cash-out": "C12", "smoke/balance.flow.yaml": "C13" }`.

`cases` wins when both name a case. Tests that are not mapped are not sent; a run with no mapped test sends nothing.

## 4. Link the project

There is no form in the studio yet. An Admin links the project through the API
(`$API` and `$AUTH` as in the [API guide](api.md); [control plane](../architecture/control-plane.md#testrail-results-built-in-slice-152-adr-0053)):

```bash
curl -s -X PUT $API/v1/projects/payments/testrail -H "$AUTH" -H 'content-type: application/json' \
  -d '{"site": "https://acme.testrail.io", "email": "qa-bot@acme.example", "projectId": 3,
       "cases": {"payments.cash-out": "C12"}}'
```

| Field | Value |
|---|---|
| `site` | Your TestRail address, for example `https://acme.testrail.io` (`https://` only) |
| `email` | The account from step 1 |
| `projectId` | The number in the TestRail project's address: `index.php?/projects/overview/3` is 3 |
| `suiteId` | Only for a project that keeps its cases in several suites: the suite's number (S4 is 4) |
| `keySecret` | The secret's name from step 2, `testrail_api_key` unless you chose another |
| `cases` | Optional: flow files or ids and their cases, as above |

Chainwright signs in to TestRail with the key and checks the project (and the suite) before it saves, and says what
is wrong if anything is. From then on, finished runs are sent; earlier runs are not. Link again to change the
mapping. `DELETE /v1/projects/payments/testrail` unlinks; test runs already sent stay in TestRail.

## What gets sent

- **One test run per Chainwright run** that finishes *Passed*, *Failed* or *Incomplete*, however it started: from the
  studio, a schedule or a pull request check. Cancelled runs and runs that could not start are not sent.
- The test run is named *Chainwright: payments on staging, 2026-12-29 09:05 UTC* and has only the mapped cases. Its
  description counts the tests that passed and links to the run.
- Each case gets a result: *Passed in Chainwright.*, *Failed in Chainwright at "The withdrawal is accepted": the
  response status was 500, not 200.*, or *Retest* for a test with steps not compiled yet. A test with a dataset is
  one result, saying how many data rows passed. Results of a second or longer include the elapsed time.
- `GET /v1/runs/<id>` answers `testRail` with the test run's state (`sending`, `sent` or `failed`), its link and why
  it is waiting or was given up. Sending happens within seconds of the run finishing; if TestRail is down,
  Chainwright keeps trying for a few hours.
- Each run is sent exactly once, even if TestRail answers slowly or a delivery is retried.

## When results do not arrive

| What you see | What to do |
|---|---|
| Linking says the secret is not set | Write the key to the secret file (step 2) and link again |
| `testrail_auth` | Check the email, that the secret holds a current key of that account, and that the API is enabled |
| *keeps its cases in several suites* | Add `suiteId` |
| `testRail.state` is `failed` with *invalid case IDs* | A mapped case is not in the project (or suite); fix the mapping |
| `testRail` is null | No test of the run is mapped to a case, or the run finished before the project was linked |
