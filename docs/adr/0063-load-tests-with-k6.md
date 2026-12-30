# 0063: Load tests are `perf` steps that the engine turns into a k6 script

- Status: Accepted
- Date: 2026-12-30

## Context

Teams want to know whether a journey still works when many people use it at once: does the balance check stay fast
with 200 agents, does the payment API fail under load. The flow format has had a `perf` channel since 0.1, with a
`profile` and a `request`, but nothing runs it (build plan M20). Slice 20.1 settles how a `perf` step becomes a load
test, where it runs and what is kept.

Load tools considered: [k6](https://github.com/grafana/k6) (one Go program, scripts in JavaScript, thresholds built
in, a JSON summary), JMeter (Java, XML plans, heavy), Gatling (JVM, Scala or Java code), Locust (Python, code) and
writing our own load generator in Node (one event loop; hard to generate steady high load and measure it honestly).
k6 is what the architecture overview has named from the start.

## Decision

### The step

```yaml
- id: balance_under_load
  name: The balance stays fast with 50 agents
  channel: perf
  request: { from: check_balance }        # copy the request of an API step, or write one out
  profile:
    users: 50                             # virtual users at the peak
    rampUp: 30s                           # from none to 50 users (optional)
    duration: 2m                          # how long the peak lasts
    thinkTime: 1s                         # each user's pause between requests (optional, default none)
    thresholds:
      p95: 800ms                          # 95% of responses within 800 ms
      errors: 1%                          # at most 1% of requests fail
      throughput: 20/s                    # at least 20 requests a second
  expect: { status: 200 }                 # optional: what a good response is
```

- **One request per step.** Each virtual user sends the step's request again and again for the whole test. The
  request is written as an API step's (`method`, `url`, `headers`, `query`, `body`), or copied from an API step of
  the same flow with `request: { from: <step id> }`, so the journey's own call is what is load tested. Validation
  checks that the step exists and is an API step with a request. `${...}` values in the request are filled in once,
  when the perf step starts, from the run as it is then (so a token from a sign-in step can be used); every request
  of the test is the same.
- **Profile.** `users` (1 to 10,000), `duration`, optional `rampUp` and `thinkTime`. k6 ramps up to `users` over
  `rampUp`, holds them for `duration`, and stops (the `ramping-vus` executor).
- **Thresholds**, in words people use: `avg`, `p50`, `p90`, `p95`, `p99` and `max` response times at most (durations),
  `errors` at most (a percentage of requests) and `throughput` at least (requests a second). Without any, the step
  has `errors: 1%`. They become k6 thresholds (`http_req_duration: ['p(95)<800']`, `http_req_failed: ['rate<0.01']`,
  `http_reqs: ['rate>=20']`).
- **A failed request** is one with no response (refused, timed out) or a status of 400 and above, or, with
  `expect: { status }` (a number or a list), any other status.
- **Outcome.** Every threshold met: `passed`. One missed: `failed`, with a message naming each in plain words, such
  as "95% of responses took up to 1.2 s; the limit is 800 ms". k6 missing, or a test that could not start: `error`.
  `assert` and `extract` work on the output as for other steps.
- **Output data:** `requests`, `failed` (requests), `errorRate` (0 to 1), `throughput` (requests a second),
  `latency: { avg, p50, p90, p95, p99, max }` in milliseconds, `users` (at the peak), `durationMs`, and
  `thresholds` (each `{ name, limit, actual, passed }`). Regex extraction reads the summary text.
- The step's default `timeout` is `rampUp + duration + 1m`; a timeout or a cancelled run stops k6.

### Guard rails

Load tests can harm systems, including ones the tester does not own. A `perf` step runs only when the environment
has a `perf:` section that allows it:

```yaml
perf:
  hosts: [api.staging.example.com, "*.test.example.com"]   # the only hosts load tests may call
  maxUsers: 200                                              # default 100
  maxDuration: 15m                                           # rampUp + duration; default 10m
  k6: /usr/local/bin/k6                                      # optional: the k6 program (default k6 on the PATH)
```

A request to any other host, or a profile over the limits, stops the step with `error` before any load is sent, and
the message says which setting to change. Without a `perf:` section, `perf` steps do not run.

### Where k6 runs

- **`cw run`**: the engine writes the script to a temporary folder and runs `k6 run` on the machine, so k6 must be
  installed there (the message says how when it is not).
- **Runs through the API and the orchestrator** (slice 20.3): on a `chainwright-perf` worker queue (ADR 0017
  already names it). The perf worker's image has k6 copied from Grafana's `grafana/k6` image at a pinned version
  (v2.4.0 when this was written). Load comes from one worker; spreading one test over several machines is not
  planned.
- k6 is AGPL-3.0. Chainwright runs the unmodified program as a separate process and does not link to it or ship a
  modified copy; images that include it say so in their notices.

### The script and secrets

- The engine generates the script from the step: the request with its values filled in, the profile as
  `options.scenarios`, the thresholds as `options.thresholds`, and `expect.status` as k6's `responseCallback`.
  Flows never contain JavaScript.
- **Secret values never go into the script.** A request that uses `${secrets.*}` gets those values from environment
  variables given to the k6 process only (`__ENV`), so the script, which is kept as evidence, holds none.

### What is kept

- **Evidence:** the generated script, k6's end-of-test summary (text), and a time series: for every 5 seconds,
  requests, failed requests, throughput, and p50, p95 and max response times, worked out by the engine from k6's
  JSON output while the test runs. The run page draws its charts from it (slice 20.3).
- The step's output data (above) is the summary kept with the run. Raw samples are not kept: a test can make
  millions. Sending samples to a store for trends is for M21 (ClickHouse).

### As built (20.2)

- `PerfAdapter` (`packages/engine/src/adapters/perf.ts`) checks the host and limits, writes the script, runs
  `k6 run --quiet --no-color --out json=<file>`, and works out every number itself from k6's JSON output
  (`http_req_duration` and `http_req_failed` points), streamed line by line. Exit code 99 (k6's "thresholds missed")
  is expected; the engine judges the thresholds. Not relying on k6's end-of-test summary keeps results the same
  across k6 versions (k6 v1 changed that summary).
- The runner copies `request: { from }` before filling in values, and gives `perf` steps their default timeout.
- Throughput is requests divided by the time from the first to the last request.
- Tests use a stand-in k6 (`fakeK6` in `@chainwright/engine/testing`) where k6 is not installed; CI installs k6
  v2.4.0, checked against its published SHA-256, and runs the same tests with the real k6.

### As built (20.3a)

- Environments in the API take a `perf:` section, checked like `--env-file`. `perf.k6` is refused there:
  environments are edited through the API and the studio, and the program they named would run on the worker. Runs
  through the API use the worker's `CW_K6` (default `k6` on the PATH), in process and in the orchestrator.
- The orchestrator image downloads the k6 v2.4.0 release archive for its architecture with `ADD --checksum`, so a
  changed file stops the build, and keeps k6's licence in `/usr/share/doc/k6`.
- The summary transcript has its own content type (`text/x-load-test-summary`) and, like the time series, stays
  inline in stored runs.

### As built (20.3b)

- The time series became the step's **results** evidence (`application/x-load-test-results+json`):
  `{ result, series }`, the output data and the 5-second slices together, so the run page reads its numbers and
  charts from one piece of evidence. It is not released yet, so the earlier series-only type was replaced, not kept.
- A slice's rate is over the part of it the test ran in: the first and last slices are usually partial, and
  dividing them by 5 seconds made throughput look like it fell at the end.
- The run page draws two line charts in SVG with no chart library: response times (p50, p95) and requests a second
  (all, failed). Each has one axis, a legend, the lines named at their ends, a crosshair with the slice's values on
  hover, and a table of every slice. The two series colours were checked for colour-blind separation and contrast on
  the light and dark surfaces. The studio's environment form takes the `perf:` section.

## Consequences

- A flow can check a journey works and, in the same run, that one of its calls holds up under load, using the same
  request, values and secrets.
- One request per step keeps tests simple and their results readable; a mix of requests needs several `perf`
  steps, one after another. Weighted multi-request scenarios can be added later if people need them.
- Nothing is load tested by accident: the environment has to name the hosts and the limits.
- `cw run` needs k6 installed for flows with `perf` steps; other steps are unaffected.
