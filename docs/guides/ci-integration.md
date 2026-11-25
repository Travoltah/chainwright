# CI integration

Any CI system that can run Node.js can run Chainwright flows with the `cw` CLI and read its JUnit report.
Store secrets in the CI system's secret store and expose them as `CW_SECRET_<NAME>` variables.

These examples run a **suite** chosen by tags: every flow under `flows/` tagged `smoke` on pull requests,
and `release-blocking` (minus `wip`) before a release. The suite gives one JUnit report and one exit code.
See [Suites and tags](suites-and-tags.md).

They assume the flows live in the same repository as the Chainwright checkout. A published
`@chainwright/cli` package and a container image are planned (see the [roadmap](../roadmap.md)).

## GitHub Actions

```yaml
name: process-tests
on: [pull_request]
jobs:
  flows:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24, cache: npm }
      - run: npm ci && npm run build
      - run: node apps/cli/dist/bin.js validate flows/
      - run: node apps/cli/dist/bin.js run flows/ --tags smoke --env-file env/qa.yaml --junit reports/smoke.xml
        env:
          CW_SECRET_PIN: ${{ secrets.CW_SECRET_PIN }}
          CW_SECRET_CORE_API_TOKEN: ${{ secrets.CORE_API_TOKEN }}
      - uses: mikepenz/action-junit-report@v4
        if: always()
        with: { report_paths: "reports/*.xml" }
```

## Jenkins

```groovy
pipeline {
  agent any
  environment {
    CW_SECRET_PIN            = credentials('chainwright-pin')
    CW_SECRET_CORE_API_TOKEN = credentials('core-api-token')
  }
  stages {
    stage('Process tests') {
      steps {
        sh 'npm ci && npm run build'
        sh 'node apps/cli/dist/bin.js validate flows/'
        sh 'node apps/cli/dist/bin.js run flows/ --tags release-blocking --exclude-tags wip --env-file env/staging.yaml --junit reports/release.xml'
      }
    }
  }
  post { always { junit 'reports/*.xml' } }
}
```

## GitLab CI

```yaml
process-tests:
  image: node:24
  script:
    - npm ci && npm run build
    - node apps/cli/dist/bin.js validate flows/
    - node apps/cli/dist/bin.js run flows/ --tags smoke --env-file env/qa.yaml --junit reports/smoke.xml
  artifacts:
    when: always
    reports:
      junit: reports/*.xml
```

## Exit codes in pipelines

`cw run` exits `0` on pass, `1` on failure, `3` when the run is incomplete (plain-English steps not yet
compiled). To allow incomplete runs without failing the job in bash:

```bash
node apps/cli/dist/bin.js run my.flow.yaml || [ $? -eq 3 ]
```
