#!/usr/bin/env bash
# Cupola 1.0.259 (the last Rust host) updates itself to this app with its own `cupola update`, from a feed,
# and the 2.x host comes up on its data. Throwaway prefix, home and data folder under /tmp, its own
# loopback port (never 3777), a loopback feed; no login service; never ~/.cupola or an installed Cupola.
#
#   distribution/macos/app/accept-update-from-rust.sh STAGING/Cupola.app [--out DIR] [--unnotarized]
#
# The app is a production-identity build (com.saimun.wonder, the published 1.0.259's own; its updater takes
# no other). The Rust app is the published one: tests/fixtures/rust-host/fetch-release downloads
# Cupola-1.0.259.zip and checks its SHA-256 (`CUPOLA_RUST_RELEASE_CACHE` names where). Needs bun.
#
# 1. the feed: this app's archive and fragment (feed-fragment.sh), assembled by scripts/prepare-cli-feed.py
#    into stable.json and versions/<v>.json, served on loopback;
# 2. 1.0.259 installed in PREFIX/Cupola.app, set up (`cupola init`, same Wi-Fi off) and started in the
#    foreground, so it keeps this script's throwaway HOME (a host that LaunchServices starts gets the
#    signed-in person's own HOME, whatever the shell's is; the launch environment does not carry it);
# 3. a device paired with it, its sealed session opened (clients/t3/cupola/cli/pack/acceptance/driver.ts);
# 4. `cupola update --check`, then `cupola update --yes`, both the 1.0.259 program, with WONDER_UPDATE_URL;
# 5. the 2.x host answers with the same host key and installation id, the device's session opens with no
#    re-pairing, `cupola status` says the new version, the upgrade step ran, and 1.0.259 is kept beside it.
#
# 1.0.259 takes only an app Gatekeeper accepts and that carries a stapled notarization ticket
# (macos.rs `verify_update`: `spctl --assess`, `xcrun stapler validate`), so step 4 completes only with a
# notarized build. --unnotarized is for a build that is signed but not notarized: the script requires
# 1.0.259 to refuse it at exactly that check and to have changed nothing, and then does by hand what
# 1.0.259 does after the check (macos.rs `update`): stop the host with the 1.0.259 program, move the app
# aside, put the new one in its place, run the new `cupola start --json`, and accept it the way
# `wait_updated_host` does, with the 1.0.259 program itself reading the running host (`cupola status
# --json`: the supervisor lock, its pid, `host.status` over its own RPC client), the pid's program being
# the new `Contents/MacOS/cupola`, and `/readyz`. Each line says whether 1.0.259 or this script did the step.
# PASS/FAIL lines; exit 0 only when all pass.
set -uo pipefail
[[ $# -ge 1 ]] || { echo 'Usage: accept-update-from-rust.sh STAGING/Cupola.app [--out DIR] [--unnotarized]' >&2; exit 2; }
SOURCE=$(cd "$(dirname "$1")" && pwd)/Cupola.app; shift
OUT="" UNNOTARIZED=0
while (( $# )); do
  case "$1" in
    --out) OUT=$2; shift 2 ;;
    --unnotarized) UNNOTARIZED=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
plist() { /usr/libexec/PlistBuddy -c "Print :$2" "$1/Contents/Info.plist"; }
[[ $(plist "$SOURCE" CFBundleIdentifier) == com.saimun.wonder ]] || { echo "Use a production-identity build (not WONDER_CLI_STAGING=1): 1.0.259 takes only its own bundle identifier" >&2; exit 2; }
NEW=$(plist "$SOURCE" CFBundleVersion)
command -v bun >/dev/null || { echo "needs bun (the pairing driver)" >&2; exit 2; }
RUST_APP=$("$REPO/tests/fixtures/rust-host/fetch-release" macos-aarch64 --unpack)/Cupola.app
OLD=$(plist "$RUST_APP" CFBundleVersion)

REAL_HOME=$HOME
# 1.0.259's updater restarts the host through LaunchServices, which gives the 2.x host this account's real
# home whatever HOME this script sets: it would register itself with Chrome there, naming the throwaway app
# (clients/t3/cupola/cli/src/chromeNative.ts). accept-update.sh has --stopped for that; 1.0.259 has no such path.
if [[ -d $REAL_HOME/.cupola || -e "$REAL_HOME/Library/LaunchAgents/com.saimun.wonder.cli.plist" || -e "$REAL_HOME/Library/Application Support/Cupola/Chrome/hosts.json" ]]; then
  echo "Cupola is set up for this account (~/.cupola, its login service or its Chrome registration exists). 1.0.259's update restarts the host through LaunchServices, which gives it this account's real home: the 2.x host would write this account's Chrome registration (~/Library/Application Support/Cupola/Chrome, NativeMessagingHosts/com.saimun.cupola.json) naming the throwaway app. Run this on a Mac account without Cupola." >&2
  exit 2
fi
# The real path (/private/tmp): what `ps` and the updater's own check report for a program started from it.
WORK=$(cd "$(mktemp -d /tmp/cupola-upd-XXXXXX)" && pwd -P)
[[ -n $OUT ]] || OUT=$WORK/out
mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd); : > "$OUT/checks.txt"
PREFIX=$WORK/Applications
APP=$PREFIX/Cupola.app
KEPT=$PREFIX/.com.saimun.wonder-previous.app
export HOME=$WORK/home WONDER_DATA_DIR=$WORK/data PATH=/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v bun)")
unset WONDER_UPDATE_URL CUPOLA_UPDATE_URL WONDER_INSTALL_DIR CUPOLA_INSTALL_DIR WONDER_UPDATE_BUNDLE HOMEBREW_PREFIX
mkdir -p "$HOME" "$PREFIX"
[[ $WONDER_DATA_DIR != "$REAL_HOME"/* && $APP != /Applications/* ]] || { echo "refusing to work outside /tmp" >&2; exit 2; }
free_port() { python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
PORT=$(free_port); while [[ $PORT == 3777 || $PORT == 3778 ]]; do PORT=$(free_port); done
FEED_PORT=$(free_port)
CUP=$APP/Contents/MacOS/cupola
failures=0
check() { if [[ $2 == 0 ]]; then echo "PASS $1" | tee -a "$OUT/checks.txt"; else echo "FAIL $1" | tee -a "$OUT/checks.txt"; failures=$((failures + 1)); fi; }
note() { echo "     $*" | tee -a "$OUT/checks.txt"; }
feed_pid=""
cleanup() {
  for program in "$CUP" "$KEPT/Contents/MacOS/cupola"; do [[ -x $program ]] && "$program" stop >/dev/null 2>&1; done
  [[ -n $feed_pid ]] && kill "$feed_pid" 2>/dev/null
  cp "$WONDER_DATA_DIR/logs/wonder.log" "$OUT/host.log" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT
healthy() { curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; }
wait_for() { local tries=$1; shift; for _ in $(seq 1 "$tries"); do "$@" && return 0; sleep 0.25; done; return 1; }
field() { python3 -I -c 'import json,sys
value = json.load(sys.stdin)
for key in sys.argv[1].split("."):
    value = value.get(key) if isinstance(value, dict) else None
print("" if value is None else value)' "$1" 2>/dev/null; }

echo "== 1. the feed: Cupola $NEW from $SOURCE"
"$REPO/distribution/macos/app/feed-fragment.sh" "$SOURCE" "$WORK/fragment" > "$OUT/feed-fragment.txt" 2>&1
check "the app's archive and feed fragment were made (feed-fragment.sh)" $?
python3 -I "$REPO/scripts/prepare-cli-feed.py" --channel stable --out "$WORK/feed" "$WORK/fragment"/macos-*.json >> "$OUT/feed-fragment.txt" 2>&1
check "the feed was assembled (prepare-cli-feed.py): stable.json, versions/$NEW.json" $?
cp "$WORK/feed/stable.json" "$OUT/stable.json" 2>/dev/null
python3 -I -m http.server "$FEED_PORT" --bind 127.0.0.1 --directory "$WORK/feed" > "$OUT/feed.log" 2>&1 &
feed_pid=$!
FEED="http://127.0.0.1:$FEED_PORT/"
NOTARIZED=1
/usr/sbin/spctl --assess --type execute "$SOURCE" >/dev/null 2>&1 && /usr/bin/xcrun stapler validate "$SOURCE" >/dev/null 2>&1 || NOTARIZED=0
note "the new app is $([[ $NOTARIZED == 1 ]] && echo 'notarized and stapled' || echo 'NOT notarized (Gatekeeper rejects it, no stapled ticket)')"

echo "== 2. Cupola $OLD, as published, in $APP"
ditto "$RUST_APP" "$APP"
check "the published $OLD app is intact (codesign, Gatekeeper)" "$(codesign --verify --deep --strict "$APP" 2>/dev/null && spctl --assess --type execute "$APP" 2>/dev/null; echo $?)"
"$CUP" init --tunnel none --origin https://cupola-update.invalid --listen "127.0.0.1:$PORT" > "$OUT/old-init.txt" 2>&1
"$CUP" lan off >> "$OUT/old-init.txt" 2>&1
WONDER_DAEMON_BIN="$APP/Contents/MacOS/wonderd" "$CUP" start --foreground > "$OUT/old-host.txt" 2>&1 &
check "$OLD answers on 127.0.0.1:$PORT" "$(wait_for 240 healthy; echo $?)"
"$CUP" status --json > "$OUT/old-status.json" 2>/dev/null
old_pid=$(field supervisorPid < "$OUT/old-status.json")
check "$OLD's supervisor (pid $old_pid) is the app's own program" "$([[ -n $old_pid && $(ps -o comm= -p "$old_pid") == "$APP/Contents/MacOS/cupola" ]]; echo $?)"
check "$OLD made its store, wonder.sqlite3" "$([[ -f $WONDER_DATA_DIR/wonder.sqlite3 ]]; echo $?)"

cat > "$WORK/update.sh" <<UPDATE
#!/usr/bin/env bash
# Step 4, run by the pairing driver between its two session checks.
set -uo pipefail
export WONDER_UPDATE_URL=$FEED
echo "== 4. $OLD's own cupola update, feed \$WONDER_UPDATE_URL"
"$CUP" update --check 2>&1 | tee "$OUT/old-update-check.txt"
"$CUP" update --yes > "$OUT/old-update.txt" 2>&1
status=\$?
cat "$OUT/old-update.txt"
echo "\$status" > "$OUT/old-update.status"
if [[ \$status == 0 ]]; then exit 0; fi
[[ $UNNOTARIZED == 1 ]] || exit \$status
# Not notarized: 1.0.259 must have refused at Gatekeeper's check and changed nothing.
grep -q '/usr/sbin/spctl failed' "$OUT/old-update.txt" || { echo "refused for another reason than Gatekeeper's assessment"; exit 1; }
[[ \$("$CUP" version --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["version"])') == $OLD ]] || { echo "the app changed"; exit 1; }
curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" || { echo "the $OLD host no longer answers"; exit 1; }
echo "$OLD refused the app that is not notarized and changed nothing; from here this script does what $OLD does after that check"
unset WONDER_UPDATE_URL
"$CUP" stop || exit 1
mv "$APP" "$KEPT" || exit 1
ditto "$SOURCE" "$APP" || exit 1
"$CUP" start --json | tee "$OUT/new-start.json"
[[ \${PIPESTATUS[0]} == 0 ]] || { echo "the new cupola start --json failed"; exit 1; }
# wait_updated_host: 60 s for the supervisor to run the new program and the host to answer $OLD's own client.
for _ in \$(seq 1 240); do
  "$KEPT/Contents/MacOS/cupola" status --json > "$OUT/old-program-reads-new-host.json" 2>/dev/null
  pid=\$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("supervisorPid") or "")' "$OUT/old-program-reads-new-host.json" 2>/dev/null)
  answers=\$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("yes" if isinstance(d.get("host"), dict) and d["host"].get("state") else "")' "$OUT/old-program-reads-new-host.json" 2>/dev/null)
  if [[ -n \$pid && \$(ps -o comm= -p "\$pid") == "$APP/Contents/MacOS/cupola" && \$answers == yes ]]; then
    echo "\$pid" > "$OUT/accepted-supervisor.pid"
    exit 0
  fi
  sleep 0.25
done
echo "within 60 s the $OLD program did not see a host whose supervisor runs $APP/Contents/MacOS/cupola and answers host.status"
cat "$OUT/old-program-reads-new-host.json"
exit 1
UPDATE

echo "== 3. a device pairs with $OLD; then the update; then its session on the new host"
( cd "$REPO" && bun clients/t3/cupola/cli/pack/acceptance/driver.ts --box "env HOME=$HOME WONDER_DATA_DIR=$WONDER_DATA_DIR" --label "Update phone" --origin https://cupola-update.invalid --upgrade "bash $WORK/update.sh" ) 2>&1 | tee "$OUT/driver.txt"
check "the pairing driver: paired with $OLD, updated, the same session opens on the new host" "${PIPESTATUS[0]}"
grep -E '^(PASS|FAIL) ' "$OUT/driver.txt" | sed 's/^/     driver: /' >> "$OUT/checks.txt"

echo "== 5. after the update"
status=$(cat "$OUT/old-update.status" 2>/dev/null || echo missing)
if [[ $status == 0 ]]; then
  check "$OLD's cupola update installed Cupola $NEW by itself: $(tail -1 "$OUT/old-update.txt")" 0
elif [[ $UNNOTARIZED == 1 ]]; then
  check "$OLD refused the app only at Gatekeeper's assessment: $(grep -m1 'spctl failed' "$OUT/old-update.txt" | cut -c1-160)" "$(grep -q '/usr/sbin/spctl failed' "$OUT/old-update.txt"; echo $?)"
  check "after that check, done by this script as $OLD does it: the $OLD program read the new host as running (supervisor pid $(cat "$OUT/accepted-supervisor.pid" 2>/dev/null), host.status answered)" "$([[ -s $OUT/accepted-supervisor.pid ]]; echo $?)"
else
  check "$OLD's cupola update installed Cupola $NEW (exit $status; --unnotarized allows a build that is not notarized)" 1
fi
check "cupola is now $NEW" "$([[ $("$CUP" version --json 2>/dev/null | field version) == "$NEW" ]]; echo $?)"
"$CUP" --json status > "$OUT/new-status.json" 2>/dev/null
check "the running host says it is Cupola $NEW (cupola status --json)" "$([[ $(field version < "$OUT/new-status.json") == "$NEW" ]]; echo $?)"
check "the host kept its installation id" "$([[ -n $(field host.hostInstallationId < "$OUT/old-status.json") && $(field host.hostInstallationId < "$OUT/new-status.json") == "$(field host.hostInstallationId < "$OUT/old-status.json")" ]]; echo $?)"
new_pid=$(field supervisorPid < "$OUT/new-status.json")
check "the recorded supervisor (pid $new_pid) runs the new app's cupola" "$([[ -n $new_pid && $(ps -o comm= -p "$new_pid") == "$APP/Contents/MacOS/cupola" ]]; echo $?)"
check "the app's Node runs the CLI as its child" "$(pgrep -P "${new_pid:-0}" -f 'Resources/host/cli.mjs' >/dev/null; echo $?)"
ready=1; for _ in $(seq 1 120); do curl -fsS -o /dev/null "http://127.0.0.1:$PORT/readyz" 2>/dev/null && { ready=0; break; }; sleep 0.25; done
note "/readyz (an agent is ready): $([[ $ready == 0 ]] && echo yes || echo 'no; this throwaway home has no agent installed, which does not undo an update')"
check "the upgrade step moved the $OLD store on the first start" "$(grep -q 'CUPOLA_UPGRADE_REPORT' "$WONDER_DATA_DIR/logs/wonder.log"; echo $?)"
grep -m1 'CUPOLA_UPGRADE_REPORT' "$WONDER_DATA_DIR/logs/wonder.log" | cut -c1-220 | sed 's/^/     /' | tee -a "$OUT/checks.txt"
check "the old database is still there" "$([[ -f $WONDER_DATA_DIR/wonder.sqlite3 ]]; echo $?)"
check "$OLD is kept beside the app ($(basename "$KEPT"))" "$([[ $(plist "$KEPT" CFBundleVersion 2>/dev/null) == "$OLD" ]]; echo $?)"
"$CUP" status 2>&1 | head -6 | sed 's/^/     /' | tee -a "$OUT/checks.txt"
echo "checks: $OUT/checks.txt"
[[ $failures == 0 ]]
