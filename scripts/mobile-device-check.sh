#!/usr/bin/env bash
# Run inside the emulator by the CI job "mobile-device" (build plan 19.3): installs ApiDemos, starts Appium, runs
# the example mobile flow (it must pass) and the wrong-value flow (it must fail, naming the field).
set -euo pipefail
adb install -r "$RUNNER_TEMP/ApiDemos-debug.apk"
# Appium's output goes to its log only, and Appium stops when this script ends, so nothing keeps the CI step open.
appium --log "$RUNNER_TEMP/appium.log" > /dev/null 2>&1 &
appium_pid=$!
trap 'kill "$appium_pid" 2> /dev/null || true' EXIT
for _ in $(seq 1 60); do curl -fs http://127.0.0.1:4723/status > /dev/null && break; sleep 1; done
curl -fs http://127.0.0.1:4723/status > /dev/null || { echo "Appium did not start"; cat "$RUNNER_TEMP/appium.log"; exit 1; }

cw() { node apps/cli/dist/bin.js "$@"; }
# When a flow fails, the screen at the failure (its page source) is the quickest way to see why.
show_screens() { grep -rl '<hierarchy' "$RUNNER_TEMP/evidence" 2> /dev/null | while read -r f; do echo "--- $f"; cat "$f"; echo; done || true; }
cw run examples/mobile/api-demos.flow.yaml --env-file examples/mobile/emulator.yaml --evidence "$RUNNER_TEMP/evidence" \
  || { show_screens; exit 1; }

set +e
cw run examples/mobile/api-demos-wrong-value.flow.yaml --env-file examples/mobile/emulator.yaml > "$RUNNER_TEMP/wrong.txt" 2>&1
code=$?
set -e
cat "$RUNNER_TEMP/wrong.txt"
if [ "$code" != 1 ]; then echo "The wrong-value flow should fail (exit 1); it exited with $code"; exit 1; fi
grep -F 'expected test id "edit" to hold "Something else", but it holds "Chainwright"' "$RUNNER_TEMP/wrong.txt" > /dev/null \
  || { echo "The failure message does not name the field and both values"; exit 1; }
echo "Mobile flows on the emulator: the example passed, and the wrong value failed with a plain message."
