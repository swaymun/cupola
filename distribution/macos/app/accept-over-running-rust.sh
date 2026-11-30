#!/usr/bin/env bash
# The update moment: a Rust Cupola host is still running on the data folder when the new app is opened
# from Finder. The first run stops the Rust host, installs the login service, and the new host starts with
# the upgrade step. Staging build, throwaway home and data folder, loopback only:
#
#   distribution/macos/app/accept-over-running-rust.sh .local/release/t3-mac/Cupola.app
#
# The Rust host is the last published Rust release, 1.0.259: tests/fixtures/rust-host/fetch-release
# downloads Cupola-1.0.259.zip, checks its SHA-256 against release.json and unpacks it. Its supervisor is
# Cupola.app/Contents/MacOS/cupola and its daemon the wonderd beside it. Nothing here builds Rust.
# PASS/FAIL lines; exit 0 only when all pass.
set -euo pipefail
SOURCE=$(cd "$(dirname "${1:?Usage: accept-over-running-rust.sh STAGING/Cupola.app}")" && pwd)/Cupola.app
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
RUST_APP=$("$REPO/tests/fixtures/rust-host/fetch-release" macos-aarch64 --unpack)/Cupola.app
WONDERD="$RUST_APP/Contents/MacOS/wonderd"
RUST_CUPOLA="$RUST_APP/Contents/MacOS/cupola"
[[ -x $WONDERD && -x $RUST_CUPOLA ]] || { echo "The pinned Rust release has no cupola and wonderd in $RUST_APP/Contents/MacOS" >&2; exit 2; }
PORT=${CUPOLA_ACCEPT_PORT:-3787}
LABEL=com.saimun.wonder.cli-staging.cli
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$SOURCE/Contents/Info.plist") == com.saimun.wonder.cli-staging ]] \
  || { echo "Use a staging build (WONDER_CLI_STAGING=1)" >&2; exit 2; }
launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && { echo "$LABEL is already loaded" >&2; exit 2; }
WORK=$(mktemp -d /tmp/cupola-overrust-XXXXXX)
APP="$WORK/Applications/Cupola.app"
unset CUPOLA_DATA_DIR # it would win over the throwaway WONDER_DATA_DIR
export HOME="$WORK/home" WONDER_DATA_DIR="$WORK/data" PATH=/usr/bin:/bin:/usr/sbin:/sbin
mkdir -p "$HOME" "$WORK/Applications"
failures=0
check() { if [[ $2 == 0 ]]; then echo "PASS $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
rust_pid=""
cleanup() {
  [[ -x "$APP/Contents/MacOS/cupola" ]] && { "$APP/Contents/MacOS/cupola" service uninstall >/dev/null 2>&1 || true; "$APP/Contents/MacOS/cupola" stop >/dev/null 2>&1 || true; }
  [[ -n $rust_pid ]] && kill "$rust_pid" 2>/dev/null || true
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
healthy() { curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; }
wait_for() { for _ in $(seq 1 120); do "$@" && return 0; sleep 0.25; done; return 1; }

# 1. The Rust host, as an installed Rust Cupola runs it (its supervisor and daemon).
"$RUST_CUPOLA" init --tunnel none --origin https://cupola-overrust.invalid --listen "127.0.0.1:$PORT" >/dev/null
WONDER_DAEMON_BIN="$WONDERD" "$RUST_CUPOLA" start --foreground >"$WORK/rust.log" 2>&1 &
rust_pid=$!
check "the Rust host answers on 127.0.0.1:$PORT (supervisor pid $rust_pid)" "$(wait_for healthy; echo $?)"
check "the Rust host made its store, wonder.sqlite3" "$([[ -f "$WONDER_DATA_DIR/wonder.sqlite3" ]]; echo $?)"

# 2. The new app replaces the old one and is opened from Finder.
ditto "$SOURCE" "$APP"
open --env "HOME=$HOME" --env "WONDER_DATA_DIR=$WONDER_DATA_DIR" --env "PATH=$PATH" -a "$APP"
stopped=1
for _ in $(seq 1 240); do kill -0 "$rust_pid" 2>/dev/null || { stopped=0; break; }; sleep 0.25; done
check "the first run stopped the Rust host" $stopped
rust_pid=""
new_host() {
  healthy || return 1
  local pid
  pid=$("$APP/Contents/MacOS/cupola" --json status | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("supervisorPid") or "")')
  # The recorded supervisor is the app's launcher (Contents/MacOS/cupola); the app's Node runs the CLI as its child.
  [[ -n $pid ]] && [[ $(ps -o comm= -p "$pid") == "$APP/Contents/MacOS/cupola" ]] && pgrep -P "$pid" -f 'Resources/host/cli.mjs' >/dev/null
}
check "the new host answers, supervised by the app's launcher and Node" "$(wait_for new_host; echo $?)"
ran=1
grep -q 'CUPOLA_UPGRADE_REPORT {"state":"history-pending"' "$WONDER_DATA_DIR/logs/wonder.log" \
  && grep -q '"ran":\["tables"\]' "$WONDER_DATA_DIR/logs/wonder.log" && ran=0
check "the upgrade step ran on the first start" $ran
grep 'CUPOLA_UPGRADE_REPORT' "$WONDER_DATA_DIR/logs/wonder.log" | head -1 | cut -c1-200 || true
check "the login service is installed" "$([[ -f "$HOME/Library/LaunchAgents/$LABEL.plist" ]]; echo $?)"
[[ $failures == 0 ]]
