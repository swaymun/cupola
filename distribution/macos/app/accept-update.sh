#!/usr/bin/env bash
# An installed Cupola.app updates itself to a newer one with `cupola update`, from a feed, and goes back
# with `cupola update --rollback`. Throwaway prefix, home and data folder under /tmp, its own loopback
# port (never 3777), a loopback feed; no login service; never ~/.cupola or an installed Cupola.
#
#   distribution/macos/app/accept-update.sh OLD/Cupola.app NEW/Cupola.app [--out DIR] [--unnotarized] [--stopped] [--feed DIR]
#                                         [--driver-repo CHECKOUT]
#
# Both apps come from scripts/package-t3-mac.sh with the same identity, NEW with a later version. Needs bun.
#
# 1. the feed: NEW's archive and fragment (feed-fragment.sh), assembled by scripts/prepare-cli-feed.py;
# 2. OLD installed in PREFIX/Cupola.app, set up and started; its update entry (`GET /api/v1/host/update`)
#    names NEW as available;
# 3. a device paired with it (clients/t3/cupola/cli/pack/acceptance/driver.ts);
# 4. `cupola update --check`, then `cupola update --yes`, both the installed program, with CUPOLA_UPDATE_URL;
# 5. the host runs NEW with the same installation id, the device's session opens, OLD is kept, and the
#    update entry offers nothing now;
# 6. `cupola update --rollback --yes` (the installed NEW): OLD runs again and is offered NEW again.
#
# `cupola update` takes only an app Gatekeeper accepts (`spctl --assess`: notarized), so step 4 completes
# only with a notarized NEW. --unnotarized is for a NEW that is signed but not notarized: the installed
# command must refuse it at exactly that check and change nothing; the update then runs from this
# checkout's own source of the same command with that one check left out
# (clients/t3/cupola/cli/pack/acceptance/macUpdate.ts). Step 6 is the installed command either way.
#
# An update of a running host restarts it through LaunchServices, and LaunchServices gives a host this
# account's real home whatever HOME this script sets: the restarted host registers itself with Chrome
# there (~/Library/Application Support/Cupola/Chrome and the browsers' NativeMessagingHosts), naming the
# throwaway app. So on an account where Cupola is set up this script refuses that path, and --stopped runs
# the update the other way a person can: `cupola stop`, `cupola update --yes` on the stopped host (the
# updater swaps the app and starts nothing), then `cupola start --foreground` from this script, which keeps
# the throwaway HOME. Everything is checked as above except the restart through LaunchServices; the real
# home's Chrome registration and login service are compared before and after.
#
# --feed DIR serves an assembled feed (scripts/assemble-release.sh: DIR/stable.json and NEW's archive)
# instead of making one from NEW, so the release's own assets are what the installed Cupola downloads.
#
# --driver-repo CHECKOUT takes the pairing driver from another checkout: OLD's own commit when pairing
# changed since (a 2.0.12 host refuses the six-digit pairing that 2.0.13's devices speak). The device it
# pairs is then one that paired before the update, as a person's phone did.
# PASS/FAIL lines; exit 0 only when all pass.
set -uo pipefail
[[ $# -ge 2 ]] || { echo 'Usage: accept-update.sh OLD/Cupola.app NEW/Cupola.app [--out DIR] [--unnotarized]' >&2; exit 2; }
OLD_APP=$(cd "$(dirname "$1")" && pwd)/Cupola.app; NEW_APP=$(cd "$(dirname "$2")" && pwd)/Cupola.app; shift 2
OUT="" UNNOTARIZED=0 STOPPED=0 FEED="" DRIVER_REPO=""
while (( $# )); do
  case "$1" in
    --out) OUT=$2; shift 2 ;;
    --unnotarized) UNNOTARIZED=1; shift ;;
    --stopped) STOPPED=1; shift ;;
    --feed) FEED=$(cd "$2" && pwd); shift 2 ;;
    --driver-repo) DRIVER_REPO=$(cd "$2" && pwd); shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
[[ -n $DRIVER_REPO ]] || DRIVER_REPO=$REPO
plist() { /usr/libexec/PlistBuddy -c "Print :$2" "$1/Contents/Info.plist"; }
OLD=$(plist "$OLD_APP" CFBundleVersion); NEW=$(plist "$NEW_APP" CFBundleVersion)
[[ $(plist "$OLD_APP" CFBundleIdentifier) == "$(plist "$NEW_APP" CFBundleIdentifier)" && $OLD != "$NEW" ]] || { echo "The two apps need one identity and two versions" >&2; exit 2; }
command -v bun >/dev/null || { echo "needs bun (the pairing driver)" >&2; exit 2; }
# The pinned Node, for macUpdate.ts.
NODE=$(cd "$REPO" && source clients/t3/scripts/toolchain.sh && t3_use_toolchain clients/t3/toolchain.json >/dev/null && command -v node)

REAL_HOME=$HOME
# What a host started through LaunchServices would write in this account's real home (chromeNative.ts,
# macApp.ts): never touched by --stopped, and compared before and after.
REAL_FILES=("$REAL_HOME/Library/Application Support/Cupola/Chrome/hosts.json" "$REAL_HOME/Library/Application Support/Cupola/Chrome/cupola-chrome"
  "$REAL_HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.saimun.cupola.json"
  "$REAL_HOME/Library/LaunchAgents/$(plist "$OLD_APP" CFBundleIdentifier).cli.plist")
real_state() { for file in "${REAL_FILES[@]}"; do if [[ -e $file ]]; then echo "$(/usr/bin/shasum -a 256 < "$file" | cut -d' ' -f1) $(stat -f %m "$file") $file"; else echo "absent $file"; fi; done; }
if [[ $STOPPED == 0 && ( -e ${REAL_FILES[0]} || -e ${REAL_FILES[3]} || -d $REAL_HOME/.cupola ) ]]; then
  echo "Cupola is set up for this account (~/.cupola, its login service or its Chrome registration exists). Updating a running host restarts it through LaunchServices, which gives it this account's real home: it would write this account's Chrome registration (~/Library/Application Support/Cupola/Chrome, NativeMessagingHosts/com.saimun.cupola.json) naming the throwaway app. Run with --stopped (the update of a stopped host; nothing goes through LaunchServices), or on an account without Cupola." >&2
  exit 2
fi
WORK=$(cd "$(mktemp -d /tmp/cupola-upd-XXXXXX)" && pwd -P)
[[ -n $OUT ]] || OUT=$WORK/out
mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd); : > "$OUT/checks.txt"
APP=$WORK/Applications/Cupola.app
export HOME=$WORK/home WONDER_DATA_DIR=$WORK/data PATH=/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v bun)")
unset WONDER_UPDATE_URL CUPOLA_UPDATE_URL WONDER_INSTALL_DIR CUPOLA_INSTALL_DIR
KEPT=$WONDER_DATA_DIR/headless/previous/Cupola.app
mkdir -p "$HOME" "$WORK/Applications"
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
  [[ -x $CUP ]] && "$CUP" stop >/dev/null 2>&1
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
entry() { curl -fsS -H "x-wonder-loopback-capability: $(cat "$WONDER_DATA_DIR/headless/loopback-capability")" "http://127.0.0.1:$PORT/api/v1/host/update"; }
runs_version() { [[ $("$CUP" --json status 2>/dev/null | field version) == "$1" ]]; }

real_state > "$OUT/real-home-before.txt"
echo "== 1. the feed: Cupola $NEW"
if [[ -n $FEED ]]; then
  SERVED=$FEED
  archive=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["artifacts"]["macos-aarch64"]["url"])' "$FEED/stable.json" 2>/dev/null)
  check "the given feed is Cupola $NEW with a Mac archive: $FEED/stable.json names ${archive:-nothing}" "$([[ $(field version < "$FEED/stable.json") == "$NEW" && -n $archive && -f $FEED/$archive ]]; echo $?)"
  mkdir -p "$WORK/unpacked" && /usr/bin/ditto -x -k "$FEED/$archive" "$WORK/unpacked" 2>/dev/null
  check "its archive holds the new app, file for file (diff -r)" "$(diff -r "$WORK/unpacked/Cupola.app" "$NEW_APP" > "$OUT/feed-archive-diff.txt" 2>&1; echo $?)"
  rm -rf "$WORK/unpacked"
else
  SERVED=$WORK/feed
  "$REPO/distribution/macos/app/feed-fragment.sh" "$NEW_APP" "$WORK/fragment" > "$OUT/feed-fragment.txt" 2>&1
  check "the app's archive and feed fragment were made (feed-fragment.sh)" $?
  python3 -I "$REPO/scripts/prepare-cli-feed.py" --channel stable --out "$WORK/feed" "$WORK/fragment"/macos-*.json >> "$OUT/feed-fragment.txt" 2>&1
  check "the feed was assembled (prepare-cli-feed.py): stable.json, versions/$NEW.json" $?
fi
python3 -I -m http.server "$FEED_PORT" --bind 127.0.0.1 --directory "$SERVED" > "$OUT/feed.log" 2>&1 &
feed_pid=$!
export CUPOLA_UPDATE_URL="http://127.0.0.1:$FEED_PORT/"
NOTARIZED=1
/usr/sbin/spctl --assess --type execute "$NEW_APP" >/dev/null 2>&1 || NOTARIZED=0
note "the new app is $([[ $NOTARIZED == 1 ]] && echo 'notarized' || echo 'NOT notarized (Gatekeeper rejects it)')"

echo "== 2. Cupola $OLD in $APP"
ditto "$OLD_APP" "$APP"
"$CUP" setup --tunnel none --origin https://cupola-update.invalid --listen "127.0.0.1:$PORT" --lan off > "$OUT/old-init.txt" 2>&1
# In the foreground, so this host keeps the throwaway HOME (LaunchServices would give it the person's own).
"$CUP" start --foreground > "$OUT/old-host.txt" 2>&1 &
check "$OLD answers on 127.0.0.1:$PORT" "$(wait_for 240 healthy; echo $?)"
check "the running host says it is Cupola $OLD (cupola status --json)" "$(wait_for 40 runs_version "$OLD"; echo $?)"
"$CUP" --json status > "$OUT/old-status.json" 2>/dev/null
entry > "$OUT/old-update-entry.json"
check "its update entry names $NEW as available: $(cat "$OUT/old-update-entry.json")" "$([[ $(field version < "$OUT/old-update-entry.json") == "$OLD" && $(field latestVersion < "$OUT/old-update-entry.json") == "$NEW" && $(field available < "$OUT/old-update-entry.json") == True ]]; echo $?)"

cat > "$WORK/update.sh" <<UPDATE
#!/usr/bin/env bash
# Step 4, run by the pairing driver between its two session checks.
set -uo pipefail
echo "== 4. the installed cupola update, feed \$CUPOLA_UPDATE_URL"
"$CUP" update --check 2>&1 | tee "$OUT/update-check.txt"
if [[ $STOPPED == 1 ]]; then
  "$CUP" stop 2>&1 | tee "$OUT/stop-before-update.txt"
fi
"$CUP" update --yes > "$OUT/update.txt" 2>&1
status=\$?
cat "$OUT/update.txt"
echo "\$status" > "$OUT/update.status"
if [[ $STOPPED == 1 && \$status == 0 ]]; then
  # The updater of a stopped host starts nothing; this start keeps the throwaway HOME.
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; then echo "the updater started a host itself"; echo started > "$OUT/update.started"; exit 1; fi
  nohup "$CUP" start --foreground > "$OUT/new-host.txt" 2>&1 &
  for _ in \$(seq 1 240); do curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null && exit 0; sleep 0.25; done
  echo "Cupola $NEW did not answer after the update"; exit 1
fi
if [[ \$status == 0 ]]; then exit 0; fi
[[ $UNNOTARIZED == 1 ]] || exit \$status
grep -q 'spctl' "$OUT/update.txt" && grep -q 'nothing changed' "$OUT/update.txt" || { echo "refused for another reason than Gatekeeper's assessment"; exit 1; }
[[ \$("$CUP" --version --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["version"])') == $OLD ]] || { echo "the app changed"; exit 1; }
curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" || { echo "the $OLD host no longer answers"; exit 1; }
echo "the installed cupola update refused the app that is not notarized and changed nothing; the same update now runs from source without that one check"
"$NODE" "$REPO/clients/t3/cupola/cli/pack/acceptance/macUpdate.ts" --app "$APP" 2>&1 | tee "$OUT/update-from-source.txt"
exit \${PIPESTATUS[0]}
UPDATE

echo "== 3. a device pairs with $OLD; then the update; then its session on the new host"
( cd "$DRIVER_REPO" && bun clients/t3/cupola/cli/pack/acceptance/driver.ts --box "env HOME=$HOME WONDER_DATA_DIR=$WONDER_DATA_DIR" --label "Update phone" --origin https://cupola-update.invalid --upgrade "bash $WORK/update.sh" ) 2>&1 | tee "$OUT/driver.txt"
check "the pairing driver: paired with $OLD, updated, the same session opens on the new host" "${PIPESTATUS[0]}"
grep -E '^(PASS|FAIL) ' "$OUT/driver.txt" | sed 's/^/     driver: /' >> "$OUT/checks.txt"

echo "== 5. after the update"
status=$(cat "$OUT/update.status" 2>/dev/null || echo missing)
if [[ $status == 0 ]]; then
  check "the installed cupola update installed Cupola $NEW by itself: $(head -1 "$OUT/update.txt")" 0
elif [[ $UNNOTARIZED == 1 ]]; then
  check "the installed cupola update refused the app only at Gatekeeper's assessment: $(grep -m1 spctl "$OUT/update.txt" | cut -c1-200)" "$(grep -q 'spctl' "$OUT/update.txt"; echo $?)"
  check "the same update from source, without that check: $(grep -m1 '^Installed' "$OUT/update-from-source.txt")" "$(grep -q "^Installed Cupola $NEW (was $OLD). The host is running again." "$OUT/update-from-source.txt"; echo $?)"
else
  check "the installed cupola update installed Cupola $NEW (exit $status; --unnotarized allows a build that is not notarized)" 1
fi
check "cupola is now $NEW" "$([[ $("$CUP" --version --json 2>/dev/null | field version) == "$NEW" ]]; echo $?)"
check "the running host says it is Cupola $NEW (cupola status --json)" "$(wait_for 40 runs_version "$NEW"; echo $?)"
"$CUP" --json status > "$OUT/new-status.json" 2>/dev/null
check "the host kept its installation id" "$([[ -n $(field host.hostInstallationId < "$OUT/old-status.json") && $(field host.hostInstallationId < "$OUT/new-status.json") == "$(field host.hostInstallationId < "$OUT/old-status.json")" ]]; echo $?)"
check "$OLD is kept for --rollback (<data>/headless/previous/Cupola.app)" "$([[ $(plist "$KEPT" CFBundleVersion 2>/dev/null) == "$OLD" ]]; echo $?)"
entry > "$OUT/new-update-entry.json"
check "its update entry offers nothing now: $(cat "$OUT/new-update-entry.json")" "$([[ $(field version < "$OUT/new-update-entry.json") == "$NEW" && $(field available < "$OUT/new-update-entry.json") == False ]]; echo $?)"
check "cupola update --check: $("$CUP" update --check 2>&1 | head -1)" "$("$CUP" update --check 2>&1 | grep -q "Cupola $NEW is up to date."; echo $?)"

echo "== 6. cupola update --rollback"
if [[ $STOPPED == 1 ]]; then
  check "the updater of the stopped host started none itself" "$([[ ! -e $OUT/update.started ]]; echo $?)"
  "$CUP" stop > "$OUT/stop-before-rollback.txt" 2>&1; stopped=$?
  check "Cupola $NEW stops (cupola stop): $(head -1 "$OUT/stop-before-rollback.txt")" "$stopped"
fi
"$CUP" update --rollback --yes > "$OUT/rollback.txt" 2>&1; rolled=$?
check "the installed cupola update --rollback: $(head -1 "$OUT/rollback.txt")" "$rolled"
check "cupola is $OLD again" "$([[ $("$CUP" --version --json 2>/dev/null | field version) == "$OLD" ]]; echo $?)"
if [[ $STOPPED == 1 ]]; then
  check "the rollback of the stopped host started none itself" "$(! healthy; echo $?)"
  "$CUP" start --foreground > "$OUT/old-host-again.txt" 2>&1 &
fi
check "the running host says it is Cupola $OLD again" "$(wait_for 80 runs_version "$OLD"; echo $?)"
check "and is offered $NEW again: $("$CUP" update --check 2>&1 | head -1)" "$("$CUP" update --check 2>&1 | grep -q "Cupola $NEW is available (this is $OLD)."; echo $?)"
real_state > "$OUT/real-home-after.txt"
check "this account's own Chrome registration and login service are as before (real-home-before.txt, real-home-after.txt)" "$(cmp -s "$OUT/real-home-before.txt" "$OUT/real-home-after.txt"; echo $?)"
echo "checks: $OUT/checks.txt"
[[ $failures == 0 ]]
