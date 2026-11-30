#!/usr/bin/env bash
# A release's Mac archive as a new Mac gets it: downloaded, quarantined, checked by Gatekeeper, started.
# Throwaway folders under /tmp, a loopback server, a free loopback port (never 3777); nothing is opened
# through LaunchServices or Finder, no login service, never ~/.cupola or an installed Cupola.
#
#   distribution/macos/app/accept-quarantined.sh FEED_DIR [--out DIR]
#
# FEED_DIR is an assembled feed (scripts/assemble-release.sh): stable.json and the Mac archive it names.
# 1. FEED_DIR is served on loopback; curl downloads stable.json and the archive into a new folder, and the
#    archive's SHA-256 is the manifest's;
# 2. the archive gets the quarantine a browser download carries (`com.apple.quarantine`, downloaded and not
#    yet approved), is unpacked with ditto, and the app and its launcher carry the quarantine too;
# 3. Gatekeeper accepts the quarantined app as notarized (`spctl --assess --type execute`), its stapled
#    ticket validates (`xcrun stapler validate`: no network needed on first open) and its signature holds;
# 4. the quarantined app's host starts on a throwaway data folder, is ready and stops
#    (clients/t3/cupola/cli/pack/startCheck.ts, which runs Contents/MacOS/cupola directly).
# Not covered: the first open from Finder (its dialog needs a person) and the login service.
# PASS/FAIL lines; exit 0 only when all pass.
set -uo pipefail
[[ $# -ge 1 ]] || { echo 'Usage: accept-quarantined.sh FEED_DIR [--out DIR]' >&2; exit 2; }
FEED=$(cd "$1" && pwd); shift
OUT=""
while (( $# )); do
  case "$1" in
    --out) OUT=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
NODE=$(cd "$REPO" && source clients/t3/scripts/toolchain.sh && t3_use_toolchain clients/t3/toolchain.json >/dev/null && command -v node)
WORK=$(cd "$(mktemp -d /tmp/cupola-quarantined-XXXXXX)" && pwd -P)
[[ -n $OUT ]] || OUT=$WORK/out
mkdir -p "$OUT" "$WORK/Downloads"; OUT=$(cd "$OUT" && pwd); : > "$OUT/checks.txt"
failures=0
check() { if [[ $2 == 0 ]]; then echo "PASS $1" | tee -a "$OUT/checks.txt"; else echo "FAIL $1" | tee -a "$OUT/checks.txt"; failures=$((failures + 1)); fi; }
server=""
cleanup() { [[ -n $server ]] && kill "$server" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT
PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
python3 -I -m http.server "$PORT" --bind 127.0.0.1 --directory "$FEED" > "$OUT/server.log" 2>&1 &
server=$!
for _ in $(seq 1 40); do curl -fsS -o /dev/null "http://127.0.0.1:$PORT/stable.json" 2>/dev/null && break; sleep 0.25; done

echo "== 1. download with curl from http://127.0.0.1:$PORT/"
curl -fsS -o "$WORK/Downloads/stable.json" "http://127.0.0.1:$PORT/stable.json"
check "curl downloaded stable.json" $?
read -r VERSION ARCHIVE SHA < <(python3 -I -c 'import json,sys
feed = json.load(open(sys.argv[1])); mac = feed["artifacts"]["macos-aarch64"]; print(feed["version"], mac["url"], mac["sha256"])' "$WORK/Downloads/stable.json")
curl -fsS -o "$WORK/Downloads/$ARCHIVE" "http://127.0.0.1:$PORT/$ARCHIVE"
check "curl downloaded $ARCHIVE (Cupola $VERSION)" $?
actual=$(/usr/bin/shasum -a 256 "$WORK/Downloads/$ARCHIVE" | cut -d' ' -f1)
check "its SHA-256 is the manifest's: $actual" "$([[ $actual == "$SHA" ]]; echo $?)"

echo "== 2. quarantine, as a browser download has it"
QUARANTINE="0081;$(printf '%08x' "$(date +%s)");curl;"
xattr -w com.apple.quarantine "$QUARANTINE" "$WORK/Downloads/$ARCHIVE"
/usr/bin/ditto -x -k "$WORK/Downloads/$ARCHIVE" "$WORK/Downloads"
APP=$WORK/Downloads/Cupola.app
check "the archive unpacks to Cupola.app" "$([[ -x $APP/Contents/MacOS/cupola ]]; echo $?)"
# A read-only file in the app (a licence text) takes no attribute; the paths that matter are checked below.
xattr -r -w com.apple.quarantine "$QUARANTINE" "$APP" 2> "$OUT/xattr-refused.txt"
for path in "$APP" "$APP/Contents/MacOS/cupola" "$APP/Contents/Resources/node/bin/node" "$APP/Contents/Helpers/WonderComputerUse"; do
  value=$(xattr -p com.apple.quarantine "$path" 2>/dev/null)
  check "quarantined: ${path#"$WORK/Downloads/"} ($value)" "$([[ $value == "$QUARANTINE" ]]; echo $?)"
done

echo "== 3. Gatekeeper"
/usr/sbin/spctl --assess --type execute -vv "$APP" > "$OUT/spctl.txt" 2>&1; assessed=$?
cat "$OUT/spctl.txt"
check "Gatekeeper accepts the quarantined app (spctl --assess --type execute): $(tr '\n' ' ' < "$OUT/spctl.txt")" "$assessed"
check "as a notarized Developer ID app" "$(grep -q 'source=Notarized Developer ID' "$OUT/spctl.txt"; echo $?)"
/usr/bin/xcrun stapler validate "$APP" > "$OUT/stapler.txt" 2>&1; stapled=$?
check "its stapled ticket validates (xcrun stapler validate): $(tail -1 "$OUT/stapler.txt")" "$stapled"
/usr/bin/codesign --verify --deep --strict "$APP" > "$OUT/codesign.txt" 2>&1; signed=$?
check "its signature holds (codesign --verify --deep --strict)" "$signed"
said=$("$APP/Contents/MacOS/cupola" --version 2>&1); ran=$?
check "the quarantined launcher runs: $said" "$([[ $ran == 0 && $said == "cupola $VERSION "* ]]; echo $?)"

echo "== 4. the host starts on a throwaway folder"
"$NODE" "$REPO/clients/t3/cupola/cli/pack/startCheck.ts" --cupola "$APP/Contents/MacOS/cupola" 2>&1 | tee "$OUT/start-check.txt"
check "the quarantined app's host starts, is ready and stops (startCheck.ts)" "${PIPESTATUS[0]}"
echo "checks: $OUT/checks.txt"
[[ $failures == 0 ]]
