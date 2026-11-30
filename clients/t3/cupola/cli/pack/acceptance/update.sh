#!/usr/bin/env bash
# `cupola update` with real Linux releases (PACKAGING.md, "Update"), on this box, in a throwaway home: no
# service, no container, nothing outside loopback and the scratch folder.
#
#   update.sh --old cupola-A-linux-x64.tar.gz --new cupola-B-linux-x64.tar.gz --out DIR
#
# 1. A loopback feed in the Rust host's format (stable.json, versions/<v>.json) offers B.
# 2. A installed with its own install.sh (--no-service), set up with `cupola setup`, started.
# 3. `cupola update --check`: B is available; nothing changed.
# 4. `cupola update`: B is downloaded, its SHA-256 and SHA256SUMS checked, the host paused, stopped, and
#    started on B; `cupola` now runs B, the host's supervisor runs B's Node and answers, A is kept.
# 5. A broken release C (B repacked as version C with a server that exits at start, SHA256SUMS rewritten)
#    is offered: `cupola update` fails, says it went back, and B runs again.
# 6. A feed whose SHA-256 is wrong: refused, nothing changed.
# 7. `cupola update --rollback`: A runs again; `cupola update` brings B back.
#
# Writes every command's output and checks.txt under --out. Exit 0 only when every check passed.
set -uo pipefail
# A caller's CUPOLA_DATA_DIR would win over the throwaway WONDER_DATA_DIR below.
unset CUPOLA_DATA_DIR
old="" new="" out=""
while (( $# )); do
  case "$1" in
    --old) old=$(realpath "$2"); shift 2 ;;
    --new) new=$(realpath "$2"); shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -f $old && -f $new && -n $out ]] || { echo 'usage: update.sh --old A.tar.gz --new B.tar.gz --out DIR' >&2; exit 2; }
mkdir -p "$out"; out=$(realpath "$out"); : > "$out/checks.txt"
version_of() { local n; n=$(basename "$1" .tar.gz); n=${n#cupola-}; echo "${n%-linux-*}"; }
A=$(version_of "$old"); B=$(version_of "$new"); C="$B.1"
arch=$(basename "$new" .tar.gz); arch=${arch##*-linux-}
target=linux-$( [[ $arch == x64 ]] && echo x86_64 || echo aarch64 )
scratch=$(mktemp -d "${TMPDIR:-/tmp}/cupola-update-accept-XXXXXX")
failures=0
check() {  # check NAME COMMAND...: records pass/fail
  local name=$1; shift
  if "$@" >>"$out/log.txt" 2>&1; then echo "PASS $name" | tee -a "$out/checks.txt"; else echo "FAIL $name" | tee -a "$out/checks.txt"; failures=$((failures + 1)); fi
}
feed_pid=""
cleanup() {
  [[ -x $scratch/home/.local/bin/cupola ]] && HOME=$scratch/home WONDER_DATA_DIR=$scratch/data "$scratch/home/.local/bin/cupola" stop >/dev/null 2>&1
  [[ -n $feed_pid ]] && kill "$feed_pid" 2>/dev/null
  rm -rf "$scratch"
}
trap cleanup EXIT

# --- The feed: archives beside stable.json, as a GitHub release holds them.
feed=$scratch/feed; mkdir -p "$feed/versions"
publish() {  # publish TARBALL VERSION [SHA]
  local sum; sum=${3:-$(sha256sum "$1" | cut -d' ' -f1)}
  cp "$1" "$feed/"
  printf '{"version":"%s","artifacts":{"%s":{"url":"%s","sha256":"%s"}}}\n' "$2" "$target" "$(basename "$1")" "$sum" > "$feed/stable.json"
  printf '{"version":"%s","artifacts":{"%s":{"url":"../%s","sha256":"%s"}}}\n' "$2" "$target" "$(basename "$1")" "$sum" > "$feed/versions/$2.json"
}
port=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$feed" > "$out/feed.log" 2>&1 &
feed_pid=$!
publish "$new" "$B"

# --- The broken release C: B as version C whose server exits at once.
broken=$scratch/broken; mkdir -p "$broken"
tar -xzf "$new" -C "$broken"
src=$broken/cupola-$B-linux-$arch; dst=$broken/cupola-$C-linux-$arch
mv "$src" "$dst"
# The version is a string literal wherever the build inlined it (cli/vite.config.ts `__CUPOLA_RELEASE_VERSION__`).
sed -i "s/\"$B\"/\"$C\"/g" "$dst/release.json" "$dst"/lib/*.mjs
printf 'process.stderr.write("acceptance: this release is broken on purpose\\n"); process.exit(3);\n' > "$dst/lib/server.mjs"
(cd "$dst" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > SHA256SUMS)
tar -czf "$scratch/cupola-$C-linux-$arch.tar.gz" -C "$broken" "cupola-$C-linux-$arch"

# --- A, installed and running in a throwaway home.
export HOME=$scratch/home WONDER_DATA_DIR=$scratch/data PATH=$scratch/home/.local/bin:/usr/bin:/bin
mkdir -p "$HOME"
tar -xzf "$old" -C "$scratch"
check "install $A (no service)" "$scratch/cupola-$A-linux-$arch/install.sh" --no-service
python3 -I - "$HOME/.local/share/cupola/install.json" "http://127.0.0.1:$port/" <<'PY'
import json, sys
path, feed = sys.argv[1], sys.argv[2]
receipt = json.load(open(path)); receipt["feed"] = feed
open(path, "w").write(json.dumps(receipt, indent=2) + "\n")
PY
hostport=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
check "init" cupola setup --tunnel none --origin "https://update-acceptance.example.ts.net" --listen "127.0.0.1:$hostport" --name "Update acceptance"
check "start $A" cupola start
up() {  # up VERSION: the supervisor runs VERSION's Node and the host answers
  local deadline=$((SECONDS + 60)) pid
  while (( SECONDS < deadline )); do
    pid=$(cupola status --json 2>/dev/null | python3 -I -c 'import json,sys; s=json.load(sys.stdin); print(s["supervisorPid"] if s["host"] else "")' 2>/dev/null)
    if [[ -n $pid ]] && ps -o args= -p "$pid" | grep -q "/versions/$1/"; then echo "host up on $1 (supervisor $pid): $(ps -o args= -p "$pid")"; return 0; fi
    sleep 0.5
  done
  echo "host not up on $1"; cupola status --json; return 1
}
check "host up on $A" up "$A"
runs() { [[ $(cupola --version --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["version"])') == "$1" ]]; }

# --- 3. Check only.
cupola update --check > "$out/check.txt" 2>&1; echo "exit $?" >> "$out/check.txt"
check "update --check names $B" grep -q "Cupola $B is available (this is $A)" "$out/check.txt"
check "update --check changed nothing" runs "$A"

# --- 4. Update.
cupola update > "$out/update.txt" 2>&1; echo "exit $?" >> "$out/update.txt"
check "update exits 0" grep -qx "exit 0" "$out/update.txt"
check "update says installed and running" grep -q "Installed Cupola $B (was $A). The host is running again." "$out/update.txt"
check "cupola runs $B" runs "$B"
check "host up on $B" up "$B"
check "$A kept" test -x "$HOME/.local/share/cupola/versions/$A/bin/cupola"
check "receipt names $A as previous" grep -q "\"previous\": \"$HOME/.local/share/cupola/versions/$A/bin/cupola\"" "$HOME/.local/share/cupola/install.json"
cat "$HOME/.local/share/cupola/install.json" > "$out/receipt-after-update.json"

# --- 5. A broken release is rolled back.
publish "$scratch/cupola-$C-linux-$arch.tar.gz" "$C"
cupola update > "$out/update-broken.txt" 2>&1; echo "exit $?" >> "$out/update-broken.txt"
check "broken update fails" grep -qx "exit 1" "$out/update-broken.txt"
check "broken update says it went back" grep -q "Cupola $C did not come up (.*), so this computer went back to the release before. Cupola $B runs again." "$out/update-broken.txt"
check "cupola still runs $B" runs "$B"
check "host up on $B after the rollback" up "$B"
check "broken release removed" test ! -e "$HOME/.local/share/cupola/versions/$C"

# --- 6. A wrong SHA-256 changes nothing.
publish "$scratch/cupola-$C-linux-$arch.tar.gz" "$C" "$(printf '0%.0s' {1..64})"
cupola update > "$out/update-bad-sha.txt" 2>&1; echo "exit $?" >> "$out/update-bad-sha.txt"
check "bad SHA-256 refused" grep -q "did not match its published SHA-256, so nothing changed" "$out/update-bad-sha.txt"
check "host still up on $B" up "$B"

# --- 7. Back and forward.
cupola update --rollback > "$out/rollback.txt" 2>&1; echo "exit $?" >> "$out/rollback.txt"
check "rollback says $A" grep -q "Went back to Cupola $A (was $B). The host is running again." "$out/rollback.txt"
check "host up on $A after --rollback" up "$A"
publish "$new" "$B"
cupola update --json > "$out/update-again.json" 2>&1; echo "exit $?" >> "$out/update-again.json"
check "update again to $B" up "$B"
cp -r "$WONDER_DATA_DIR/headless/logs" "$out/host-logs" 2>/dev/null
echo "failures: $failures" | tee -a "$out/checks.txt"
(( failures == 0 ))
