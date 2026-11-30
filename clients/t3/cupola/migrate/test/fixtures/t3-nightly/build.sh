#!/usr/bin/env bash
# Rebuilds statev2.sqlite here: a T3 Code home written by the installed T3 Code Nightly itself.
#
#   bash clients/t3/cupola/migrate/test/fixtures/t3-nightly/build.sh
#
# The Nightly server (the desktop app's bundled `t3 serve`) runs on a throwaway home, a throwaway
# HOME and a free loopback port, with telemetry off and nothing but /usr/bin:/bin and the stand-in
# `kiro-cli` (kiro-cli-stub.py: scripted replies, no network, no model) on its PATH. Projects and
# threads are made with T3 Code's own CLI (`t3 project add`, `t3 thread start|send`). The owner's
# ~/.t3 is never read or written. Needs macOS with "T3 Code (Nightly).app" (or T3_NIGHTLY_APP).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app="${T3_NIGHTLY_APP:-/Applications/T3 Code (Nightly).app}"
binary="$app/Contents/MacOS/$(basename "$app" .app)"
entry="$app/Contents/Resources/app.asar/apps/server/dist/bin.mjs"
[ -x "$binary" ] || { echo "T3 Code Nightly is not installed at $app" >&2; exit 75; }

# Stable paths: the threads record their Project's folder.
root=/tmp/cupola-t3nightly-fixture
rm -rf "$root"
mkdir -p "$root/bin" "$root/home/userdata" "$root/user" "$root/garden" "$root/recipes" "$root/trails" "$root/attic"
cp "$here/kiro-cli-stub.py" "$root/bin/kiro-cli"
chmod +x "$root/bin/kiro-cli"
printf 'Beds A and C had tomatoes last year.\n' > "$root/garden/notes.md"
cat > "$root/home/userdata/settings.json" <<JSON
{"providerInstances":{"kiro":{"driver":"kiro","enabled":true,"config":{"binaryPath":"$root/bin/kiro-cli"}}}}
JSON

t3() {
  ( cd "$root/garden" && env -i HOME="$root/user" PATH="$root/bin:/usr/bin:/bin" SHELL=/bin/sh TMPDIR="${TMPDIR:-/tmp}" \
      T3CODE_HOME="$root/home" T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true \
      ELECTRON_RUN_AS_NODE=1 "$binary" "$entry" "$@" 2> >(grep -v codesign_util >&2) )
}

port="$(/usr/bin/python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
t3 serve --base-dir "$root/home" --host 127.0.0.1 --port "$port" > "$root/serve.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do
  grep -q "T3 Code server is ready" "$root/serve.log" && break
  kill -0 "$server" 2>/dev/null || { cat "$root/serve.log" >&2; exit 1; }
  /usr/bin/perl -e 'select(undef,undef,undef,0.25)'
done
grep -q "T3 Code server is ready" "$root/serve.log" || { echo "T3 Code Nightly did not start" >&2; exit 1; }

project() { t3 project add --base-dir "$root/home" --title "$1" "$2" | tee -a "$root/build.log"; }
start() { # <folder> <title> <message>  → the thread's id
  t3 thread start --base-dir "$root/home" --provider kiro --model default --title "$2" --wait --json "$1" "$3" \
    | tee -a "$root/build.log" | /usr/bin/python3 -I -c 'import json,sys;r=json.load(sys.stdin);assert r["status"]=="completed",r;print(r["threadId"])'
}
send() { t3 thread send --base-dir "$root/home" --wait --json "$1" "$2" >> "$root/build.log"; }

project "Garden planner" "$root/garden"
project "Recipe box" "$root/recipes"
project "Trail map" "$root/trails"
project "Attic" "$root/attic"

beds="$(start "$root/garden" "Plan the spring beds" "Which beds get tomatoes this year?")"
send "$beds" "Make a plan for rotating them."
send "$beds" "Now edit the notes to say so."
start "$root/garden" "Seed order" "What seeds do we still need?" > /dev/null
start "$root/recipes" "Sunday soup" "Draft a plan for a soup with what is in season." > /dev/null
start "$root/trails" "Ridge loop" "How long is the ridge loop?" > /dev/null
start "$root/attic" "Old boxes" "What is in the old boxes?" > /dev/null
# A Project removed in T3 Code, with the chat it had.
t3 project remove --base-dir "$root/home" --force "$root/attic" | tee -a "$root/build.log"

kill "$server"
wait "$server" 2>/dev/null || true
trap - EXIT

# One file, no write-ahead log beside it.
rm -f "$here/statev2.sqlite"
/usr/bin/sqlite3 "$root/home/userdata/statev2.sqlite" "VACUUM INTO '$here/statev2.sqlite'"
/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" > "$here/VERSION"
/usr/bin/sqlite3 "$here/statev2.sqlite" "SELECT COUNT(*) || ' migrations, newest ' || MAX(migration_id) FROM effect_sql_migrations" >> "$here/VERSION"
cat "$here/VERSION"
rm -rf "$root"
