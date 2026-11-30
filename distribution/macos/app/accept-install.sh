#!/usr/bin/env bash
# Install and start check for a staging Cupola.app (WONDER_CLI_STAGING=1 scripts/package-t3-mac.sh), on a
# throwaway home and data folder, so it never touches an installed Cupola, ~/.cupola or its login service:
#
#   distribution/macos/app/accept-install.sh .local/release/t3-mac/Cupola.app [WORK_DIR]
#
# 1. "installs": ditto the app into WORK_DIR/Applications (never /Applications);
# 2. opens it the way Finder does (LaunchServices, no arguments) with the throwaway HOME and data
#    folder in its environment (`open --env`): the first run sets up, installs the staging LaunchAgent
#    (com.saimun.wonder.cli-staging.cli), which starts the host through LaunchServices;
# 3. measures the time from the open to the host answering /healthz (/readyz also needs an agent program,
#    and this PATH has none), and checks the process tree
#    descends from the app's launcher;
# 4. `cupola stop` and `cupola start` through the app; `status --check`; `stop --uninstall`; removes everything.
# PATH holds no agent programs, so no provider starts. Prints PASS/FAIL lines; exit 0 only when all pass.
set -euo pipefail
SOURCE=$(cd "$(dirname "${1:?Usage: accept-install.sh STAGING/Cupola.app [WORK_DIR]}")" && pwd)/Cupola.app
WORK=${2:-$(mktemp -d /tmp/cupola-accept-XXXXXX)}
PORT=${CUPOLA_ACCEPT_PORT:-3787}
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$SOURCE/Contents/Info.plist") == com.saimun.wonder.cli-staging ]] \
  || { echo "Use a staging build (WONDER_CLI_STAGING=1): this check installs a LaunchAgent" >&2; exit 2; }
LABEL=com.saimun.wonder.cli-staging.cli
launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && { echo "$LABEL is already loaded; run with a clean session" >&2; exit 2; }
failures=0
check() { if [[ $2 == 0 ]]; then echo "PASS $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
now() { python3 -c 'import time; print(time.time())'; }

APP="$WORK/Applications/Cupola.app"
export HOME="$WORK/home" WONDER_DATA_DIR="$WORK/data" PATH=/usr/bin:/bin:/usr/sbin:/sbin
mkdir -p "$WORK/Applications" "$HOME"
cleanup() {
  "$APP/Contents/MacOS/cupola" stop --uninstall >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  [[ ${CUPOLA_ACCEPT_KEEP:-0} == 1 ]] || rm -rf "$WORK"
}
trap cleanup EXIT

ditto "$SOURCE" "$APP"
check "installed a copy at $APP ($(du -sk "$APP" | cut -f1) KiB)" 0
# Set up first on loopback only (no Tailscale serve on this Mac's real tailnet); the first run keeps it.
"$APP/Contents/MacOS/cupola" setup --tunnel none --origin https://cupola-accept.invalid --listen "127.0.0.1:$PORT" --lan off >/dev/null

started=$(now)
# -g: never brought to the front (the app has no window; nothing here may take the keyboard from whoever uses this Mac).
open -g --env "HOME=$HOME" --env "WONDER_DATA_DIR=$WONDER_DATA_DIR" --env "PATH=$PATH" -a "$APP"
ready=1
for _ in $(seq 1 240); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; then ready=0; break; fi
  sleep 0.25
done
check "opened from Finder: the host answers /healthz $(python3 -c "print('%.2f' % ($(now) - $started))") s after the open" $ready
plist="$HOME/Library/LaunchAgents/$LABEL.plist"
check "the first run installed the LaunchAgent $plist" "$([[ -f $plist ]]; echo $?)"
plutil -p "$plist" | sed -n '1,20p'
check "launchd has $LABEL" "$(launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; echo $?)"
supervisor=$("$APP/Contents/MacOS/cupola" --json status | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("supervisorPid") or "")')
# The recorded supervisor is the app's launcher (what Cupola 1.0.x's updater looks for); the app's Node runs the CLI as its child.
check "the supervisor (pid $supervisor: $(ps -o command= -p "$supervisor" | cut -c1-120)) is the app's launcher" \
  "$([[ $(ps -o command= -p "$supervisor") == */Applications/Cupola.app/Contents/MacOS/cupola\ __macos-serve\ * ]]; echo $?)"
check "the app's Node runs the CLI as the launcher's child" "$(pgrep -P "$supervisor" -f 'Resources/host/cli.mjs' >/dev/null; echo $?)"
"$APP/Contents/MacOS/cupola" status
# /healthz is Cupola's routes; T3's server says it is ready a moment later.
server=1
for _ in $(seq 1 120); do
  if grep -q "CUPOLA_SERVER_READY" "$WONDER_DATA_DIR/logs/wonder.log" 2>/dev/null; then server=0; break; fi
  sleep 0.25
done
check "the host log has T3's server ready line" $server

"$APP/Contents/MacOS/cupola" stop
check "cupola stop: /healthz no longer answers" "$(! curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; echo $?)"
started=$(now)
"$APP/Contents/MacOS/cupola" start
ready=1
for _ in $(seq 1 240); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; then ready=0; break; fi
  sleep 0.25
done
check "cupola start (through LaunchServices): ready $(python3 -c "print('%.2f' % ($(now) - $started))") s after the command" $ready

"$APP/Contents/MacOS/cupola" status --check --json
check "status --check passes (exit 0) on the running host" $?
"$APP/Contents/MacOS/cupola" stop --uninstall
check "stop --uninstall removed the LaunchAgent" "$([[ ! -f $plist ]] && ! launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; echo $?)"
check "stop --uninstall stopped the host: /healthz no longer answers" "$(! curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; echo $?)"
echo "Work folder: $WORK (removed at exit unless CUPOLA_ACCEPT_KEEP=1)"
[[ $failures == 0 ]]
