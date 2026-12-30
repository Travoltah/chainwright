# Mobile steps

A `mobile` step uses an Android app the way a person does: it taps, types, scrolls and checks what the screen shows.
Chainwright drives the app through an [Appium](https://appium.io) server, one action at a time
([ADR 0061](../adr/0061-mobile-steps-with-appium.md)), so a flow can sign in to an agent app, cash out, then check
the API and the database in the steps after.

Status: Android: `cw run`, runs through the API and the orchestrator, the AI Author, self-healing and
`cw record --mobile`, each checked on an Android emulator in CI. iOS follows Android.

```yaml
- id: cash_out_in_app
  channel: mobile
  actions:
    - launch
    - fill: { target: { placeholder: Agent ID }, value: "${data.agent}" }
    - fill: { target: { testId: pin }, value: "${secrets.agent_pin}" }
    - tap: { role: button, name: Log in }
    - expect: { target: { label: Balance }, contains: "KES" }
    - read: { name: balance, target: { testId: balance } }
  extract: { balance: values.balance }
```

## 1. Start an Appium server

Chainwright talks to an Appium server (3 or 4; CI uses 4.1) over HTTP; it does not start one. On the machine with the emulator or
phone (Node.js 22.22 or 24.15 or later for Appium 4, and the Android SDK with `adb`):

```sh
npm install -g appium
appium driver install uiautomator2
emulator -avd Pixel_8 &          # or plug in a phone with USB debugging on
appium                            # listens on http://127.0.0.1:4723
```

Keep Appium's insecure features off (do not start it with `--allow-insecure`): with them, capabilities can run
commands on that machine.

A device farm (BrowserStack, Sauce Labs, TestingBot and others) works the same way: use its WebDriver address as
`server`, and its user name and key as below.

To try it, install Appium's sample app, ApiDemos (from the
[android-apidemos releases](https://github.com/appium/android-apidemos/releases)), with `adb install
ApiDemos-debug.apk`, then run the example: `cw run examples/mobile/api-demos.flow.yaml --env-file
examples/mobile/emulator.yaml`. CI runs the same on an emulator for every push, and also records that journey with
`cw record --mobile` from a script and runs the recording (see [Recording mobile steps](#recording-mobile-steps)).

## 2. Configure it in the environment file

```yaml
mobile:
  server: http://127.0.0.1:4723   # the Appium server; no user name or password in the address
  app: /builds/agent-app.apk      # a path or URL the Appium server can read
  # or, for an app already installed:
  # appPackage: com.demo.agent
  # appActivity: .MainActivity
  device: emulator-5554           # optional: which device, when several are attached
  actionTimeout: 10s              # how long each action waits for its element
  screenshots: every-step         # every-step (default), on-failure or off
  reset: true                     # true (default): the app starts with fresh data for every run
  heal: suggest                   # suggest (default), use or off: what a run does when an element is missing
  capabilities:                   # optional: more Appium capabilities ("appium:" is added when missing)
    language: sw
  # For a device farm:
  # username: my-farm-user
  # passwordSecret: farm_key      # the secret holding the key; for cw run, CW_SECRET_FARM_KEY
```

`platform` is `android`, the default; `ios` is refused until it is built. Unknown settings are rejected, so typos
are caught, and an address with a password in it is refused with a message saying to use `passwordSecret`.

## 3. Find elements the way a person would

| Target | Finds | Example |
|---|---|---|
| `{ role, name }` | An element by its role and name (its accessibility label, else its text) | `{ role: button, name: Log in }` |
| `{ label }` | By accessibility label (Android `content-desc`) | `{ label: Balance }` |
| `{ text }` | By visible text | `{ text: Transaction successful }` |
| `{ placeholder }` | A field by its hint | `{ placeholder: Agent ID }` |
| `{ testId }` | By `resource-id`, with or without the package prefix | `{ testId: pin }` |
| `{ xpath }` | An XPath over the screen (fallback) | `{ xpath: '//android.widget.Button[@text="Pay"]' }` |

Roles: `button`, `textbox`, `checkbox`, `switch`, `radio`, `image`, `text`, `link`, worked out from the element's
class (an `EditText` is a `textbox`, an `ImageButton` a `button`).

`exact: true`, `nth: 0` and `within: <target>` work as for [web steps](web.md#3-find-elements-the-way-a-person-would).
Names and texts match without regard to case, as part of the text, unless `exact: true`. Only elements on the screen
count. If a target matches several elements, the step stops with
`button "Pay" matches 2 elements. Add nth: 0 or within: to pick one` rather than guessing.

The `xpath` fallback reads paths of class names (or `*`) with `[@attribute="value"]`, `[contains(@attribute,
"value")]` and positions such as `[2]`.

## 4. Actions

Each action is a map with one key, or one of the words `launch` and `hideKeyboard`.

| Action | Does |
|---|---|
| `launch` | Brings the app to the front |
| `launch: fresh` | Closes the app, clears its data and starts it again |
| `tap: <target>` | Taps |
| `fill: { target, value }` | Clears a field and types the value |
| `press: back` | Presses `back`, `enter`, `home` or `search` |
| `scroll: { to: <target>, direction: down }` | Swipes until the element is on the screen, up to 10 times (`direction`: `down` by default, or `up`, `left`, `right`) |
| `swipe: up` | One swipe: `up`, `down`, `left` or `right` (the way the finger moves) |
| `hideKeyboard` | Closes the on-screen keyboard (nothing happens when none is showing) |
| `waitFor: <target>` or `waitFor: { target, state: hidden }` | Waits until the element is on the screen, or gone |
| `expect: { target, … }` | Checks the screen; see below |
| `read: { name, target, attribute? }` | Saves the element's text (or an attribute such as `content-desc`) as `values.<name>` |
| `screenshot: label` | Adds a screenshot to the evidence |

`expect` waits up to `actionTimeout` for the screen to match, then fails the step:

| Field | Passes when |
|---|---|
| `text: Completed` | The element's text (else its label) is exactly this, spaces normalised |
| `contains: Completed` | Its text contains this |
| `visible: true` / `false` | It is on the screen / not on it |
| `value: "500"` | A field holds this |
| `count: 2` | This many elements match |
| `enabled: true` / `false` | It can / cannot be used |

## 5. Use the result

A mobile step's output, for `extract` and `assert`:

- `values`: everything saved with `read`;
- `screen`: the texts on the last screen, in order;
- `app`: the package of the app in front, such as `com.demo.agent`.

Regex extraction reads the screen's texts, one per line.

## How sessions work

The first mobile step of a run starts an Appium session (which installs or opens the app; with `reset: true` its
data starts fresh), and later mobile steps of the same run use it. It ends when the run ends. Each data row is its
own run, with its own session. A step that times out ends the session, so the next step starts clean.

Starting a session can take 15 seconds or more on an emulator, and it counts towards the first mobile step's time
limit (30 seconds unless the step sets `timeout:`). Give that step `timeout: 2m` so a slow start does not use up
the time its actions need.

Runs started from the studio or the API work the same way. Environments stored there take the same `mobile:`
section (its `passwordSecret` is added to the environment's secret names). With the orchestrator, mobile steps run on
workers that serve the `mobile` queue (`CW_WORKER_QUEUES` including `mobile`, or not set), so only start those where
the Appium server or device farm can be reached. Each step may run on a different one of those workers. They share
the run's session, whose id is kept with the run, and the session ends when the flow finishes. If a worker stops
mid-run, Appium closes the session after `newCommandTimeout` (300 seconds unless `capabilities` sets it).

## When the app changes: self-healing

Mobile steps heal the way web steps do ([When the page changes](web.md#when-the-page-changes-self-healing)). Runs
through the API keep a fingerprint of the element each `tap`, `fill` and `read` used in a passing step: its role,
name and text, its class, its resource-id, hint and accessibility label, the containers around it and where it is
on the screen. When an element is missing later, the screen at the failure is compared with that fingerprint, and
only a clear winner counts:

- `heal: suggest` (the default): the step still ends in error, and its message names the likely element, such as
  `It is probably button "Sign in" now (match 0.87)`. The fix waits in **Proposed fixes** in the studio.
- `heal: use`: the action is tried on the likely element, and if it works the step passes, marked healed; later
  steps of the same run use the new target too. The flow file does not change until someone accepts the fix.
- `heal: off`: no looking.

A healed target is always written in the forms of section 3, most readable first: role and name, label, test id,
hint, then text. A mobile fix in **Proposed fixes** has no before and after pictures yet; its description and what
matched say which element it is.

## Writing mobile steps with the Author

Write the step in plain English (`intent:`), as for any channel, and let the [AI Author](ai-author.md) fill in the
actions. With `--explore` and an environment with a `mobile:` section, it runs the flow's earlier steps on the
device, opening the app when no earlier step did, and reads the screen the step starts on:

```bash
cw author flows/agent/balance.flow.yaml --env-file env/emulator.yaml --explore
```

The Author is shown one line per element, such as `button "Log in" (testId login, disabled)` or `text "Balance"
(text "KES 12,500", testId balance)`, so it writes targets the app really has. Values from secrets are masked
before it sees them. Without a screen it guesses the names and says so with a lower confidence. Exploring runs the
earlier steps for real, so use a test device and test accounts. The studio explores the same way when the chosen
environment has a `mobile:` section.

## Recording mobile steps

`cw record --mobile` writes a mobile step from what you do, so you do not have to look up the elements' names.
Appium cannot see a person's own touches on a device, so the recorder works through the terminal: it starts the app,
lists the elements on the screen, and does on the device what you pick from the list:

```text
$ cw record flows/agent/sign-in.flow.yaml --mobile --env-file env/emulator.yaml
On the screen of com.demo.agent:
    1. text "Agent sign-in" (testId title)
    2. textbox "Agent ID" (testId agent)
    3. textbox "PIN" (testId pin)
    4. button "Log in" (testId login, disabled)
record> type 2 A-204
  ✓ fill hint "Agent ID" with "A-204"
record> type 3 4321
  ✓ fill hint "PIN" with "${secrets.pin}"
record> 4
  ✓ tap button "Log in"
record> done
```

| Line | Does |
| --- | --- |
| `tap <n>`, or just `<n>` | taps element n |
| `type <n> <text>` | types the text into field n, replacing what it holds |
| `tap Views`, `tap "1. Light Theme"`, `type edit Chainwright` | the same, naming the element instead: its name, text, label, hint or test id, exactly (case ignored), else the one element that contains it |
| `back`, `enter`, `home`, `search` | presses that key |
| `swipe <up\|down\|left\|right>` | swipes the screen; the finger moves that way |
| `hide` | hides the keyboard |
| `list` | reads the screen again (after the app changed by itself) |
| `done` / `cancel` | saves the step / stops without saving |

- Each action is done the way a run does it, so a recorded step replays as it was recorded. An action that fails is
  explained and not recorded, and you carry on.
- Each element gets the most readable target that finds only it: role and name, label, test id, hint, then text,
  with fields found by their hint first (a field's name changes once something is typed). Alike elements get `nth`;
  an element with nothing readable gets its place on the screen (`xpath`), which breaks more easily.
- Text typed into a password field, or a field named like a PIN, password, token or one-time code, is written as
  `${secrets.<name>}`, and cw says which `CW_SECRET_...` variable to set. The terminal still shows what you type, so
  record with test accounts.
- After each action the recorder waits, up to 5 seconds, for the screen to stop changing before it lists it.
- The step starts with `launch`, gets `timeout: 2m` (starting the app can take a minute on an emulator), and has
  actions only: add `expect` checks afterwards. A new file gets a flow with one step; an existing flow gets a new step
  at the end of `steps:`.
- Lines can be piped in (`cw record ... --mobile < script.txt`) for scripted recordings; the end of the input saves.
  Name the elements in a script rather than numbering them, since numbers depend on what else is on the screen. CI
  records ApiDemos this way in `scripts/mobile-device-check.sh`:

```text
tap Views
tap Controls
tap "1. Light Theme"
type edit Chainwright
hide
tap "Checkbox 1"
back
back
done
```

## Results and evidence

- **Transcript:** each action with ✓ or ✗ and how long it took.
- **Screenshots:** after each step (`screenshots: every-step`), and when an action fails (unless `off`).
- **The screen at failure:** the page source (XML), to see what was on the screen.

A failed check (`expect`) fails the step; a missing element, or an Appium server that cannot be reached, stops it
with `error` and a message saying what to fix.

## Secrets

Type secrets with `${secrets.name}`: the value is masked as `••••` in the transcript, messages and reports.
Validation warns when a literal value is typed into a field named like a PIN or password. Screenshots are not
masked (Android shows password fields as dots), so use test accounts.
