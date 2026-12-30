# 0061: Mobile steps drive Appium over WebDriver, one action at a time

- Status: Accepted
- Date: 2026-12-29

## Context

Many mobile-money customers use an app rather than USSD. The flow format has had `mobile` steps since 0.1, with a
list of `actions` like web steps, but nothing runs them (build plan M19). Phase 3 starts with a runner for them.

What the engine needs from a mobile driver, by what Chainwright already does for web steps:

- **One action at a time from TypeScript.** The engine runs, masks, times and records each action, and the
  orchestrator runs each step as an activity. Healing (ADR 0048) retries one action with another element.
- **The screen's element tree.** Targets in the names people see, fingerprints for healing, grounding for the AI
  Author, and the recorder all read it.
- **Screenshots**, for evidence and visual checks.
- **Android first, then iOS**, and device farms, without a different runner for each.
- **Running where the devices are.** Emulators and phones are attached to some machine; workers should not have to
  be on it.

The two candidates named in the build plan:

- **Appium 3.** A server that speaks the W3C WebDriver protocol over HTTP, with a driver per platform
  (UiAutomator2 for Android, XCUITest for iOS). Every command is one HTTP request; the page source (`GET
  /session/:id/source`) is the element tree as XML. Device farms (BrowserStack, Sauce Labs, TestingBot and others)
  run the same protocol.
- **Maestro.** Tests are YAML flows run by its command-line tool (a JVM program). It is quick to start with and
  waits well, but it runs whole flows; its maintainers do not recommend driving it from code, and the ways around
  that are running the command-line tool per flow or its MCP server for AI agents.

## Decision

1. **Appium 3, over plain WebDriver HTTP.** The mobile adapter sends WebDriver requests with `fetch` to an Appium
   server named in the environment. No Appium client library: the commands used are few (session, source, find,
   click, value, clear, actions, keys, screenshot, delete), and a stand-in server in the tests answers them. Android
   uses the UiAutomator2 driver; iOS (XCUITest) follows once Android works. Maestro is not used: a runner that hands
   over whole flows cannot mask, time, heal or record single actions, and that is what the engine is built on.

2. **The environment's `mobile:` section** says where and what to run:

   ```yaml
   mobile:
     server: http://127.0.0.1:4723   # the Appium server (no user or password in the address)
     username: farm-user             # optional, for device farms: sent as basic auth with...
     passwordSecret: farm_key        # ...this secret as the password
     platform: android               # android (UiAutomator2); ios later
     app: /builds/demo-money.apk     # a path or URL the Appium server can read; or, for an installed app,
     appPackage: com.demo.money      # appPackage and appActivity (Android) / bundleId (iOS)
     appActivity: .MainActivity
     device: emulator-5554           # optional device name or id
     capabilities: {}                # optional extra capabilities, passed through (`appium:` added when missing)
     actionTimeout: 10s              # how long each action waits for its element
     screenshots: every-step         # every-step (default), on-failure or off
     reset: true                     # true (default): the app starts with fresh data for every run
     heal: suggest                   # as for web
   ```

   Credentials never go in `server`; validation refuses an address with a user or password, as for databases.

3. **One Appium session per flow run** (per data row), started at the first mobile step and ended when the run ends,
   like web sessions. Starting a session takes seconds, so steps share it.

4. **Targets in the names people see**, the same forms as web where they mean the same thing:

   | Target | Finds (Android / iOS) |
   |---|---|
   | `{ role, name }` | By role and name: `button`, `textbox`, `checkbox`, `switch`, `radio`, `image`, `text`, `link`, mapped from the element's class; the name is its accessibility label, else its text |
   | `{ label }` | By accessibility label (`content-desc` / `label`) |
   | `{ text }` | By visible text |
   | `{ placeholder }` | A field by its hint (`hint` / `placeholderValue`) |
   | `{ testId }` | By `resource-id` (with or without the package prefix) / accessibility identifier (`name`) |
   | `{ xpath }` | An XPath over the page source (fallback) |

   `exact`, `nth` and `within` work as for web. The engine resolves targets itself, on the page source, the same way
   on both platforms: it reads the source, finds the matching nodes (one is required, as for web), then asks Appium
   for that node by its absolute XPath to act on it. So targets, fingerprints, healing and the Author share one
   reading of the screen, and a target that matches several elements stops the step with the same message as web.

5. **Actions**, single-key maps as for web:

   | Action | Does |
   |---|---|
   | `launch` or `launch: fresh` | Brings the app to the front; `fresh` restarts it with its data cleared |
   | `tap: <target>` | Taps the element |
   | `fill: { target, value }` | Clears a field and types the value |
   | `press: back` | Presses `back`, `enter`, `home` or `search` |
   | `scroll: { to: <target>, direction }` | Swipes (default `down`) until the element is on screen, up to 10 times |
   | `swipe: up` | One swipe: `up`, `down`, `left` or `right` |
   | `hideKeyboard` | Closes the on-screen keyboard |
   | `waitFor`, `expect`, `read`, `screenshot` | As for web; `expect` takes `text`, `contains`, `visible`, `value`, `count` and `enabled` |

6. **Output and evidence.** A mobile step's output is `values` (from `read`), `screen` (the visible texts of the last
   screen, in order) and `app` (the package or bundle in front). Regex extraction reads `screen`. Evidence: a
   screenshot after each step (per `screenshots`), the page source and a screenshot when an action fails, and the
   transcript of actions. Typed values from secrets are masked as `••••` like web.

7. **Where it runs.** Through the orchestrator, mobile steps run on a `mobile` worker queue, so the workers that can
   reach an Appium server or a device farm are the only ones that take them. Through the CLI they run wherever `cw
   run` can reach the server.

8. **Tests.** The adapter's tests use a stand-in WebDriver server that answers with recorded page sources. A CI job
   starts an Android emulator (with KVM on the Ubuntu runner), installs Appium 3 and the UiAutomator2 driver with
   pinned versions for that job only, and runs a mobile flow against Appium's sample app, ApiDemos, downloaded at a
   pinned version and checked against its SHA-256. A Demo Money app can replace it later.

### As built (slice 19.2)

- The engine reads page sources with a small parser of its own (elements and attributes only), and the `xpath`
  fallback reads a subset of XPath: paths of class names or `*`, with `[@attr="value"]`, `[contains(@attr,
  "value")]` and positions. Appium's own XPath engine is used only for the absolute paths the engine builds.
- `platform: ios` is refused with a message until iOS is built. `hideKeyboard` with no keyboard showing does
  nothing. `launch` needs the app's package, from `appPackage` or the session Appium starts.
- `@chainwright/engine/testing` has a stand-in Appium server that plays a scripted app (`startAppiumStandIn`,
  `agentApp`), for the engine's and the CLI's tests.

### As built (slice 19.3)

- Appium 4 was released after this decision (4.0.0 in November 2026), and current UiAutomator2 drivers (10.x)
  need it. Its changes remove old protocol parts and server flags that Chainwright never used, so the adapter is
  the same for Appium 3 and 4. CI pins Appium 4.1.0 and UiAutomator2 10.8.6.
- CI's `mobile-device` job runs on an API 34 emulator through `ReactiveCircus/android-emulator-runner`, pinned by
  commit, with ApiDemos v6.0.18 checked against its SHA-256. The example flows are in `examples/mobile/`.

### As built (slice 19.5b)

- The Author writes mobile steps from the screen: the explorer replays the earlier steps (as ADR 0039 does for web),
  opening the app when no earlier step did, and gives the step an outline of the screen's elements in a
  `<mobile_screen>` tag that the system prompt marks as data from the system under test. The outline is text, one line
  per element, rather than the raw page source: it is far shorter, and it names elements in the forms targets use.
- The system prompt describes the mobile actions and targets; it had said they were the same as web's.

### As built (slice 19.5a)

- Mobile elements are fingerprinted and healed with web's rules (ADR 0048): a mobile element is described in web's
  terms, with its class as the tag, its short resource-id as `data-testid`, its hint as `placeholder` and its
  accessibility label as `aria-label`, so `heal.ts` scores both alike. `tap`, `fill` and `read` are healed. The
  screen at the failure is the one compared, and the candidate's target is a mobile target that finds only it.
- Accepting a fix reads a mobile step with the mobile parsers. Mobile fixes have no before and after pictures:
  outlining an element on a device screenshot is left for later.

### As built (slice 19.4)

- Environments stored in the control plane take `mobile:`, checked like `--env-file`; `mobile.passwordSecret`
  joins the environment's secret names. Both executors pass it to the mobile adapter.
- The orchestrator runs each step in its own activity, possibly on another `mobile` worker, so the session of
  decision 3 cannot live in one adapter. In orchestrated runs the adapter keeps the session id in the run's memory
  (`RunState.memory.mobile`, stored in Postgres with the run): the next mobile step carries on with that session
  from any worker, closing an activity's adapters leaves it open, and `finishFlow` ends it
  (`endRememberedMobileSession`). A worker that dies mid-run leaves the session to Appium, which closes sessions
  idle for `newCommandTimeout` (300 seconds by default). If Appium has closed it, the step ends in error saying so,
  and the next mobile step starts a new session.

## Consequences

- Any Appium server or device farm works, and iOS needs a new capability set and role map rather than a new runner.
- An Appium server is another thing to run. The mobile guide (written in slice 19.2) says how to start one for an
  emulator, and Compose does not include one: emulators need hardware acceleration that Docker Desktop
  rarely has.
- Reading the page source before each action costs a request (tens of milliseconds on an emulator), traded for one
  way to find elements on both platforms.
- An Appium server that was started with insecure features (`--allow-insecure`) lets capabilities run shell
  commands on the device's host. Chainwright never asks for those features, and the guide says to keep them off.

## Alternatives considered

- **Maestro**, through its command-line tool for each step: one JVM start per action, no session between them, and
  no way to read the element tree between actions without a second tool.
- **Espresso and XCUITest directly:** fast and reliable, but each needs test code built into the app and a runner per
  platform.
- **Detox:** made for React Native apps only.
- **An Appium client library (WebdriverIO):** a large dependency for a dozen HTTP commands, and its waiting and
  element handling would sit beside the engine's own.
