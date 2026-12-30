# 0062: The mobile recorder lists the screen and does what the person picks

- Status: Accepted
- Date: 2026-12-30

## Context

Build plan slice 19.6 asks for `cw record --mobile`: turning taps and typing on a device into mobile steps, as the
web recorder ([ADR 0060](0060-web-recorder.md)) does for a browser.

The web recorder listens to events in the page. A device has no such hook: Appium (UiAutomator2) can read the screen
and act on it, but it cannot see what a person does with their own finger. The ways round that are platform tools
that tap into input events (`adb shell getevent`, which gives raw coordinates and needs device access Chainwright does
not have through a device farm), instrumenting the app under test (not possible for apps people do not build), or
Appium Inspector's way: the person acts through the tool and the tool records it.

## Decision

- **The person acts through Chainwright.** `MobileRecorder` (`packages/engine/src/recorder-mobile.ts`) starts the
  app, reads the screen and numbers its elements (the same lines the Author is shown, slice 19.5b). The person picks
  what to do: tap an element, type into a field, press back, enter, home or search, swipe, hide the keyboard. Each
  action is done through the mobile adapter as a one-action mobile step, so recording and replay use the same code,
  and only actions that pass are recorded. A failed action is explained in plain words and the recording goes on.
- **Targets in the names people see.** Each element gets the first target that finds only it, in the healing order
  (ADR 0048): role and name, accessibility label, test id, hint, then text, each also with `exact: true`. Fields
  try their hint first, because a field's name becomes its text once something is typed. Alike elements get the first
  readable target with `nth`; an element with nothing readable gets its absolute `xpath`, as the web recorder falls
  back to a CSS path.
- **Secrets are never written.** Text typed into a password field, or a field whose hint or id reads like a PIN,
  password, token or one-time code, or text shaped like a key (the web recorder's `looksSecret`) becomes
  `${secrets.<name>}`, named from the field's hint; typing into that field again reuses the name.
- **The CLI reads one line per action**, from the terminal or from piped input, so a recording can be scripted
  (slice 19.6b records ApiDemos in CI that way). Piped lines are not echoed; each recorded action is shown with
  secrets masked. The file is written as the web recorder writes it (`recordedFlowText`, now with a channel): a new
  flow, or a step added at the end of `steps:`, starting with `launch`, actions only.
- Recording takes no screenshots and does not heal; the Appium session ends when the recording does.

### As built (19.6b)

- Elements can be picked by name instead of number: the one whose name, text, label, hint or test id is exactly what
  was typed (case ignored), else the one that contains it; several give a message listing their numbers. Scripts
  name elements, since numbers depend on the rest of the screen.
- After an action the screen is listed once two reads in a row agree (up to 5 seconds), so a screen still moving
  is not listed half-drawn.
- A recorded mobile step gets `timeout: 2m`, as the example flows have: it starts with `launch`, and starting the app
  can take a minute on an emulator.
- The CI job `mobile-device` records the ApiDemos journey from a script on an Android emulator, checks that all nine
  actions were saved, and runs the recorded flow.

## Consequences

- Recorded mobile steps read like hand-written ones and replay the way they were recorded.
- Recording is slower than using the phone directly: each action waits for Appium and the screen is read again after
  it. People see the device (or emulator window) beside the terminal.
- Typed text shows in a terminal, though not in the file: recordings should use test accounts, as runs do.
- Gestures beyond swipes (long press, pinch, drag) are not recorded; they are not mobile actions yet either.
- The studio has no mobile Record page yet; it would need the device's screen streamed, like the web screencast.
