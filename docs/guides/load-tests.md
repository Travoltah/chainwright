# Load tests

A `perf` step checks that one call of a journey holds up when many people use it at once: Chainwright sends the
request again and again from many virtual users with [k6](https://k6.io), measures response times, failures and
throughput, and passes the step when they stay within the thresholds you set ([ADR 0063](../adr/0063-load-tests-with-k6.md)).

Status: available in `cw run`, through the API and the orchestrator, and on the studio's run page.

## 1. Install k6

`cw run` starts k6 on the machine it runs on. Install k6 (Chainwright is tested with v2.4.0) from
[Grafana's install guide](https://grafana.com/docs/k6/latest/set-up/install-k6/), or set `perf.k6` to where it is.
k6 is a separate program under the AGPL-3.0 licence; Chainwright runs it unchanged.

## 2. Allow the hosts in the environment

Load tests can harm the systems they call, so they run only against hosts the environment lists:

```yaml
# env/staging.yaml
env:
  coreApi: https://api.staging.example.com
perf:
  hosts: [api.staging.example.com, "*.test.example.com"]   # exact names, or any name under a domain
  maxUsers: 200          # the most users a load test may ask for (default 100)
  maxDuration: 15m       # the longest rampUp plus duration (default 10m)
  k6: /usr/local/bin/k6  # optional: the k6 program (default: k6 on the PATH)
```

A request to another host, or a profile over the limits, stops the step before any load is sent, and the message
says which setting to change. Without a `perf:` section, `perf` steps do not run.

## 3. Write the step

```yaml
steps:
  - id: check_balance
    channel: api
    request:
      url: "${env.coreApi}/v1/balance"
      headers: { authorization: "Bearer ${secrets.api_token}" }
    assert: { status: 200 }

  - id: balance_under_load
    name: The balance stays fast with 50 agents
    channel: perf
    request: { from: check_balance }     # the same call, or write a request out as in an API step
    profile:
      users: 50
      rampUp: 30s
      duration: 2m
      thinkTime: 1s
      thresholds:
        p95: 800ms
        errors: 1%
        throughput: 20/s
```

- `request: { from: <step id> }` copies an API step's request, so the call you check works is the call you load
  test. `${...}` values are filled in once, when the load test starts, so a token from an earlier step works.
- `users` ramp up over `rampUp`, stay for `duration`, and each pauses `thinkTime` between requests.
- **Thresholds:** `avg`, `p50`, `p90`, `p95`, `p99` and `max` are response times at most; `errors` is the share of
  requests that may fail; `throughput` is the requests a second the test must reach. With none, the step has
  `errors: 1%`.
- A request fails when it gets no response or a status of 400 and above. `expect: { status: 200 }` (or a list)
  says which statuses are good instead.
- The step's `timeout` is `rampUp + duration + 1m` unless you set one.

All fields are in the [flow format reference](../reference/flow-format.md#load-test-steps-perf).

## 4. Read the result

```text
✗ balance_under_load [Performance] The load test missed a threshold: 95% of responses took up to 1.2 s; the limit is 800 ms
```

- **Evidence:** a summary (requests, users, throughput, failures, response times, and ✓ or ✗ for each threshold),
  the results (the output data below and the requests over time in 5-second slices, as JSON), the k6 script, and
  k6's own output.
- **In the studio**, the run page shows the numbers, each threshold, and charts of response times (p50, p95) and
  requests a second (all, failed) over the test, with a table of every slice ([Studio](studio.md#runs)).
- **Output data** for `assert` and `extract`: `requests`, `failed`, `errorRate`, `throughput`,
  `latency.{avg,p50,p90,p95,p99,max}` (milliseconds), `users`, `durationMs` and `thresholds`.
- Secret values in the request reach k6 as an environment variable, never in the script, and the script in the
  evidence holds nothing from the flow.

Load comes from the one machine running k6, so very large tests are limited by it. Raw samples are not kept.

## Through the API and the orchestrator

Give the project's environment a `perf:` section like the one above (`PUT .../environments/<name>`). Load tests then
run like any step: in the API's process, or on the orchestrator's `chainwright-perf` queue.

- The orchestrator image includes k6 v2.4.0. A worker started another way needs k6 on its PATH, or `CW_K6` set to
  it. The API's own process needs the same when runs execute in process (`CW_RUN_EXECUTOR=in-process`).
- **`perf.k6` is refused in environments**: the program would run on the worker, so the worker chooses it.
- The run keeps the summary and the results with the step, inline, so the run page can show them.
- Admins and Owners can also edit the `perf:` section on the studio's environment page.
