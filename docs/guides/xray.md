# Results in Xray

A project can send each finished run's results to Xray, the test management app in Jira. Every run imports one
**test execution** with a result for each test that is mapped to an Xray test: **PASSED**, **FAILED** (with the step
that failed and why) or **TODO** (the test has plain-English steps that are not compiled yet). The test execution and
every result link back to the run in the studio, where the steps, requests, responses and screenshots are. How it
works is in [ADR 0055](../adr/0055-xray-results.md); it works like [Results in Zephyr Scale](zephyr.md) and
[Results in TestRail](testrail.md).

You need:

1. an Xray API key (a client id and a client secret);
2. the API key on the server, as two secrets;
3. your tests mapped to Xray tests;
4. the project linked to Xray.

## 1. An API key

In Jira, go to **Apps**, **Xray**, **API Keys** (a Jira administrator can do this), and create an API key for the
account Chainwright should act as (a separate account such as `qa-bot@acme.example` makes it clear which test
executions Chainwright added). The account needs to create issues in the project. Xray shows a **client id** and a
**client secret**; treat the secret like a password.

## 2. Put the API key on the server

The API reads the client id and secret from its secret store when it sends results; the database only ever holds the
secrets' **names**, by default `xray_client_id` and `xray_client_secret`.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md#secrets-for-runs)):

```bash
printf '%s' 'the-client-id' > deploy/compose/secrets/xray_client_id
printf '%s' 'the-client-secret' > deploy/compose/secrets/xray_client_secret
```

**Running the API yourself:** put the same files in the folder `CW_SECRETS_DIR` points at. Set `CW_STUDIO_URL` to the
studio's address as people reach it, so the results link to their run.

## 3. Map tests to Xray tests

An Xray test is a Jira issue, with a key such as **PAY-12**. Say which Xray test a test covers in either of two ways:

- in the flow, with `requirement:` and the `Xray:` prefix (the [flow format](../reference/flow-format.md)):

  ```yaml
  flow: Agent cash-out
  id: payments.cash-out
  requirement: Xray:PAY-12
  ```

  A bare `requirement: PAY-12` is not sent: that key is as likely a story the flow covers, and Xray refuses a whole
  import that names an issue that is not a test.

- or in the link, with `cases`, from a flow file or flow id to an Xray test, which keeps the flow's `requirement:`
  free for a Jira story: `"cases": { "payments.cash-out": "PAY-12", "smoke/balance.flow.yaml": "PAY-13" }`.

`cases` wins when both name a test. Tests that are not mapped are not sent; a run with no mapped test sends nothing.

## 4. Link the project

There is no form in the studio yet. An Admin links the project through the API (`$API` and `$AUTH` as in the
[API guide](api.md); [control plane](../architecture/control-plane.md#xray-results-built-in-slice-153b-adr-0055)):

```bash
curl -s -X PUT $API/v1/projects/payments/xray -H "$AUTH" -H 'content-type: application/json' \
  -d '{"projectKey": "PAY", "jiraSite": "https://acme.atlassian.net",
       "cases": {"payments.cash-out": "PAY-12"}}'
```

| Field | Value |
|---|---|
| `projectKey` | The Jira project's key, such as `PAY` |
| `jiraSite` | Optional: your Jira site, so the run links to its test execution |
| `apiUrl` | Optional: a regional address such as `https://eu.xray.cloud.getxray.app/api/v2` (default: `https://xray.cloud.getxray.app/api/v2`) |
| `clientIdSecret`, `clientSecretSecret` | The secrets' names from step 2, `xray_client_id` and `xray_client_secret` unless you chose others |
| `cases` | Optional: flow files or ids and their Xray tests, as above |

Chainwright signs in to Xray and checks the project before it saves. From then on, finished runs are sent; earlier
runs are not. Link again to change the mapping. `DELETE /v1/projects/payments/xray` unlinks; test executions already
sent stay in Xray.

## What gets sent

- **One test execution per Chainwright run** that finishes *Passed*, *Failed* or *Incomplete*, however it started.
  Cancelled runs and runs that could not start are not sent.
- The test execution's summary is *Chainwright: payments on staging, 2026-12-29 09:05 UTC*. Its description counts the
  tests that passed and links to the run.
- Each mapped test gets a result with its status and a comment: *Passed in Chainwright in 1.3 s.*, *Failed in
  Chainwright at "The withdrawal is accepted": ...* or *Not run completely ...*, with the link. A test with a dataset
  is one result, saying how many data rows passed.
- `GET /v1/runs/<id>` answers `xray` with the test execution's state (`sending`, `sent` or `failed`), its key, its
  link in Jira (when `jiraSite` is set) and why it is waiting or was given up. If Xray is down, Chainwright keeps
  trying for a few hours. Each run is sent exactly once.

## When results do not arrive

| What you see | What to do |
|---|---|
| Linking says a secret is not set | Write the client id and secret to the secret files (step 2) and link again |
| `xray_auth` | The secrets do not hold a current API key; create a new one |
| `xray_not_found` | Check the project key, and that the API key's account can see the project |
| `xray.state` is `failed` with *Test with key PAY-12 not found* | A mapped issue does not exist or is not an Xray test; fix the mapping |
| `xray` is null | No test of the run is mapped to an Xray test, or the run finished before the project was linked |
