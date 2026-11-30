#!/usr/bin/env bash
# The Linux release on clean boxes (PACKAGING.md, "Acceptance"). Two throwaway containers with systemd
# as init and nothing of Cupola in them:
#
#   fresh    Ubuntu 22.04 (glibc 2.35, the baseline): install.sh, the service starts, the oracle's pairing
#            driver pairs a device, then three cold starts to /healthz and three idle-memory readings,
#            a clean stop, and the release's uninstaller.
#   upgrade  Ubuntu 24.04: the Rust release installed by its own installer (tests/fixtures/rust-host/install.sh)
#            from a loopback feed, initialized and run as its service, a device paired; then the new release's install.sh
#            replaces it in place and the same device's session must open on the new host, with the
#            upgrade (migration) recorded.
#
#   clean-box.sh --tarball cupola-V-linux-x64.tar.gz --out DIR [--only fresh|upgrade] [--rust DIR]
#
# The Rust release is the last one published, 1.0.259: tests/fixtures/rust-host/fetch-release downloads it,
# checks its SHA-256 against release.json and unpacks it. --rust names another folder holding the Rust
# host's `cupola` and `wonderd`. Nothing here builds Rust. Needs docker, bun,
# sudo (nsenter, dropping page caches) and python3. Everything is written under --out; the containers are
# removed at the end. Exit 0 only when every check passed.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../../../.." && pwd)
tarball="" rust="" out="" only=""
while (( $# )); do
  case "$1" in
    --tarball) tarball=$(realpath "$2"); shift 2 ;;
    --rust) rust=$(realpath "$2"); shift 2 ;;
    --out) out=$2; shift 2 ;;
    --only) only=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -f $tarball && -n $out ]] || { echo 'usage: clean-box.sh --tarball FILE --out DIR [--only fresh|upgrade] [--rust DIR]' >&2; exit 2; }
mkdir -p "$out"; out=$(realpath "$out"); : > "$out/checks.txt"
name=$(basename "$tarball" .tar.gz)
version=${name#cupola-}; version=${version%-linux-*}
# An arm64 archive runs in an arm64 box under QEMU user emulation (qemu-user-static with binfmt's F flag):
# the same checks, but its timings and memory say nothing about a real machine, so they are skipped.
case $name in
  *-linux-x64) platform=linux/amd64 machine=x86_64 tag=jammy ;;
  *-linux-arm64) platform=linux/arm64 machine=aarch64 tag=jammy-arm64 ;;
  *) echo "unknown architecture in $name" >&2; exit 2 ;;
esac
failures=0
pass() { echo "PASS $*" | tee -a "$out/checks.txt"; }
fail() { echo "FAIL $*" | tee -a "$out/checks.txt"; failures=$((failures + 1)); }
expect() { local what=$1; shift; if "$@"; then pass "$what"; else fail "$what"; fi; }

image() {  # image TAG BASE [PLATFORM]
  docker build -q --platform "${3:-linux/amd64}" --build-arg "BASE=$2" -t "$1" "$here" >/dev/null || { echo "docker build $1 failed" >&2; exit 1; }
  echo "$1 $(docker image inspect "$1" --format '{{.Id}} {{.Os}}/{{.Architecture}}') from $2" >> "$out/images.txt"
}
start_box() {  # start_box NAME IMAGE [PLATFORM]
  docker rm -f "$1" >/dev/null 2>&1
  docker run -d --platform "${3:-linux/amd64}" --name "$1" --hostname "$1" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /run/lock "$2" >/dev/null
  local deadline=$((SECONDS + 180))
  until [[ $(bx "$1" 'systemctl --user is-system-running' 2>/dev/null) =~ running|degraded ]]; do
    (( SECONDS < deadline )) || { echo "$1: the user's systemd did not start" >&2; return 1; }
    sleep 0.5
  done
}
# bx BOX COMMAND: a login shell as the box's user, in their systemd session (as after signing in).
bx() {
  docker exec -u user -w /home/user -e XDG_RUNTIME_DIR=/run/user/1000 \
    -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus "$1" bash -lc "$2"
}
box_prefix() { echo "docker exec -u user -w /home/user -e XDG_RUNTIME_DIR=/run/user/1000 -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus $1"; }
put() {  # put BOX FILE: copied to the user's home, owned by them
  docker cp "$2" "$1:/home/user/" >/dev/null && docker exec "$1" chown -R user:user "/home/user/$(basename "$2")"
}
# driver BOX ARGS...: the oracle's pairing driver, on this machine, inside the box's network namespace.
driver() {
  local box=$1; shift
  local pid; pid=$(docker inspect -f '{{.State.Pid}}' "$box")
  sudo nsenter -t "$pid" -n -- sudo -u "$(id -un)" env "PATH=$PATH" "HOME=$HOME" \
    bun "$here/driver.ts" --box "$(box_prefix "$box")" "$@"
}
wait_healthz() {  # wait_healthz BOX: ms until /healthz answers, from now
  bx "$1" 'start=$(date +%s%N); for i in $(seq 1 1200); do curl -sf -o /dev/null http://127.0.0.1:3777/healthz && break; sleep 0.05; done;
    curl -sf -o /dev/null http://127.0.0.1:3777/healthz || exit 1; echo $(( ($(date +%s%N) - start) / 1000000 ))'
}

# --------------------------------------------------------------------------------------- fresh
fresh() {
  local box=cupola-fresh log="$out/fresh.log"
  image "cupola-clean-box:$tag" ubuntu:22.04 "$platform"
  start_box "$box" "cupola-clean-box:$tag" "$platform" || { fail "fresh: box started"; return; }
  {
    echo "== the box"
    bx "$box" 'uname -m; getconf GNU_LIBC_VERSION; . /etc/os-release; echo "$PRETTY_NAME"; command -v node || echo "no node on PATH"; command -v cupola || echo "no cupola on PATH"'
    put "$box" "$tarball"
    echo "== tar -xzf $(basename "$tarball") && ./install.sh"
    bx "$box" "tar -xzf $(basename "$tarball") && cd $name && ./install.sh"
    echo "install.sh exit $?"
  } > "$log" 2>&1
  cat "$log"
  expect "fresh: install.sh installed and started the service" grep -q '^install.sh exit 0$' "$log"
  local first; first=$(wait_healthz "$box")
  expect "fresh: /healthz answers after install" test -n "$first"
  {
    echo "== after install (a new login shell)"
    bx "$box" 'command -v cupola; readlink -f "$(command -v cupola)"; cupola version; cupola status; systemctl --user is-active wonder.service; systemctl --user is-enabled wonder.service'
    echo "== ~/.config/systemd/user/wonder.service"; bx "$box" 'cat ~/.config/systemd/user/wonder.service'
    echo "== ~/.local/share/cupola/install.json"; bx "$box" 'cat ~/.local/share/cupola/install.json'
  } > "$out/fresh-state.txt" 2>&1
  cat "$out/fresh-state.txt"
  expect "fresh: cupola is on PATH and is this release" grep -q "^cupola $version (linux $machine)" "$out/fresh-state.txt"
  expect "fresh: the service is active and enabled" bash -c "grep -qx active '$out/fresh-state.txt' && grep -qx enabled '$out/fresh-state.txt'"
  expect "fresh: the unit runs the release's own Node" grep -q "^ExecStart=\"/home/user/.local/share/cupola/versions/$version/node/bin/node\" \"/home/user/.local/share/cupola/versions/$version/lib/cli.mjs\" start --foreground" "$out/fresh-state.txt"

  echo "== pairing (tests/oracle/tools via driver.ts)"
  driver "$box" --label "Fresh-box phone" | tee "$out/fresh-pair.txt"
  expect "fresh: the pairing driver passed" grep -q '"failures":0' "$out/fresh-pair.txt"
  bx "$box" 'cupola status' | tee -a "$out/fresh-state.txt" | grep -q 'Phones:   1 paired' && pass "fresh: cupola status counts the paired phone" || fail "fresh: cupola status counts the paired phone"

  if [[ $machine == aarch64 ]]; then
    echo "== measurements skipped: $machine runs under QEMU emulation here"
  else
    measure "$box"
  fi
  stop_and_uninstall "$box"
}

measure() {
  local box=$1
  echo "== measurements"
  local size_tar size_unpacked parts
  size_tar=$(stat -c %s "$tarball")
  size_unpacked=$(bx "$box" "du -sb ~/.local/share/cupola/versions/$version | cut -f1")
  parts=$(bx "$box" "cd ~/.local/share/cupola/versions/$version && du -sb node lib/node_modules lib/share && find lib -maxdepth 1 -name '*.mjs' -printf '%s\n' | awk '{s+=\$1} END {print s \"\tlib/*.mjs\"}'")
  : > "$out/fresh-runs.jsonl"
  for run in 1 2 3; do
    bx "$box" 'systemctl --user stop wonder.service'
    sync; sudo sh -c 'echo 3 > /proc/sys/vm/drop_caches'
    # Cold start: page cache dropped, then the service starts; /healthz and T3's server ready file timed apart.
    local timing
    timing=$(bx "$box" 'ready=$HOME/.cupola/t3/userdata/cupola-server.json; start=$(date +%s%N); systemctl --user start wonder.service;
      h=""; r=""; for i in $(seq 1 1200); do
        [ -z "$h" ] && curl -sf -o /dev/null http://127.0.0.1:3777/healthz && h=$(( ($(date +%s%N) - start) / 1000000 ));
        [ -z "$r" ] && [ -f "$ready" ] && r=$(( ($(date +%s%N) - start) / 1000000 ));
        [ -n "$h" ] && [ -n "$r" ] && break; sleep 0.02; done; echo "$h $r"')
    sleep 30  # idle: nothing connected, nothing asked
    local memory
    memory=$(bx "$box" 'cg=$(systemctl --user show -p ControlGroup --value wonder.service); rss=0; pss=0; n=0;
      for p in $(cat /sys/fs/cgroup$cg/cgroup.procs); do
        r=$(awk "/^Rss:/ {print \$2}" /proc/$p/smaps_rollup 2>/dev/null); s=$(awk "/^Pss:/ {print \$2}" /proc/$p/smaps_rollup 2>/dev/null);
        rss=$((rss + ${r:-0})); pss=$((pss + ${s:-0})); n=$((n + 1)); done;
      echo "$n $rss $pss $(systemctl --user show -p MemoryCurrent --value wonder.service)"')
    read -r healthz ready <<< "$timing"
    read -r procs rss pss current <<< "$memory"
    echo "{\"run\":$run,\"coldStartHealthzMs\":${healthz:-null},\"coldStartServerReadyMs\":${ready:-null},\"idleProcesses\":$procs,\"idleRssKiB\":$rss,\"idlePssKiB\":$pss,\"cgroupMemoryCurrentBytes\":${current:-null}}" | tee -a "$out/fresh-runs.jsonl"
  done
  python3 -I - "$out/fresh-runs.jsonl" "$size_tar" "$size_unpacked" "$parts" > "$out/measurements.json" <<'PY'
import json, statistics, sys
runs = [json.loads(line) for line in open(sys.argv[1])]
median = lambda key: statistics.median(run[key] for run in runs)
parts = {line.split('\t')[1]: int(line.split('\t')[0]) for line in sys.argv[4].splitlines() if '\t' in line}
print(json.dumps({
  "archiveBytes": int(sys.argv[2]), "unpackedBytes": int(sys.argv[3]), "unpackedParts": parts,
  "coldStartHealthzMsMedian": median("coldStartHealthzMs"), "coldStartServerReadyMsMedian": median("coldStartServerReadyMs"),
  "idleRssMiBMedian": round(median("idleRssKiB") / 1024, 1), "idlePssMiBMedian": round(median("idlePssKiB") / 1024, 1),
  "cgroupMemoryCurrentMiBMedian": round(median("cgroupMemoryCurrentBytes") / 1048576, 1), "runs": runs}, indent=2))
PY
  cat "$out/measurements.json"
}

stop_and_uninstall() {
  local box=$1
  echo "== stop (the ffi-rs exit trap: fff loads ffi-rs on the main thread)"
  {
    bx "$box" 'pid=$(pgrep -f "/lib/server\.mjs --base-dir"); echo "server pid $pid maps ffi-rs: $(grep -c ffi-rs /proc/$pid/maps)"'
    bx "$box" 'cupola stop; systemctl --user is-active wonder.service; systemctl --user show -p ExecMainStatus -p Result wonder.service'
    bx "$box" 'echo "crash lines in the host log: $(grep -E -c "Segmentation fault|SIGSEGV|SIGABRT|Aborted|core dumped|FATAL ERROR" ~/.cupola/logs/wonder.log)"'
    # The server alone: started, ready, SIGTERM. Effect's runMain ends an interrupted program with 130.
    bx "$box" 'v=~/.local/share/cupola/versions/'"$version"'; d=$(mktemp -d); T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true $v/node/bin/node $v/lib/server.mjs --base-dir $d > $d/out.log 2>&1 & p=$!;
      for i in $(seq 1 600); do grep -q CUPOLA_SERVER_READY $d/out.log && break; sleep 0.05; done; m=$(grep -c ffi-rs /proc/$p/maps); kill -TERM $p; wait $p; echo "direct server: ffi-rs maps $m, exit $?"'
  } > "$out/fresh-stop.txt" 2>&1
  cat "$out/fresh-stop.txt"
  expect "fresh: the host stopped and the service is inactive" bash -c "grep -qx inactive '$out/fresh-stop.txt' && grep -q 'Result=success' '$out/fresh-stop.txt'"
  expect "fresh: no crash in the host log" grep -q 'crash lines in the host log: 0$' "$out/fresh-stop.txt"
  expect "fresh: the server alone exits 130 (interrupt) after loading ffi-rs, not a crash" grep -Eq 'direct server: ffi-rs maps [1-9][0-9]*, exit 130' "$out/fresh-stop.txt"

  echo "== uninstall (the Rust release's uninstall.sh, unchanged, on this receipt)"
  {
    bx "$box" 'cupola service uninstall && ~/.local/share/cupola/uninstall.sh; echo "uninstall exit $?"; ls ~/.local/share/cupola 2>&1; hash -r; command -v cupola || echo "no cupola on PATH"; ls ~/.cupola/headless/config.json'
  } > "$out/fresh-uninstall.txt" 2>&1
  cat "$out/fresh-uninstall.txt"
  expect "fresh: uninstall removed the install and kept the data" bash -c "grep -q 'uninstall exit 0' '$out/fresh-uninstall.txt' && grep -q 'no cupola on PATH' '$out/fresh-uninstall.txt' && grep -q '/home/user/.cupola/headless/config.json' '$out/fresh-uninstall.txt'"
  docker logs "$box" > "$out/fresh-box-console.txt" 2>&1
  docker rm -f "$box" >/dev/null
}

# --------------------------------------------------------------------------------------- upgrade
upgrade() {
  local box=cupola-upgrade log="$out/upgrade.log"
  [[ $machine == x86_64 ]] || { echo "== upgrade skipped: the Rust fixture is x86_64 and $name is not"; return; }
  [[ -n $rust ]] || rust=$("$repo/tests/fixtures/rust-host/fetch-release" linux-x86_64 --unpack) || { fail "upgrade: the pinned Rust release downloaded and matched its SHA-256"; return; }
  [[ -x $rust/cupola && -x $rust/wonderd ]] || { fail "upgrade: $rust holds cupola and wonderd"; return; }
  image cupola-clean-box:noble ubuntu:24.04
  start_box "$box" cupola-clean-box:noble || { fail "upgrade: box started"; return; }
  # The Rust release as its own installer takes it: a feed with stable.json and the archive, on loopback.
  local feed="$out/rust-feed" old_version
  old_version=$("$rust/cupola" version --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["version"])')
  rm -rf "$feed"; mkdir -p "$feed/stage"
  cp "$rust/cupola" "$rust/wonderd" "$repo/uninstall.sh" "$feed/stage/"
  tar -C "$feed/stage" -czf "$feed/cupola-$old_version-linux-x86_64.tar.gz" cupola wonderd uninstall.sh
  printf '{"version":"%s","artifacts":{"linux-x86_64":{"url":"cupola-%s-linux-x86_64.tar.gz","sha256":"%s"}}}\n' \
    "$old_version" "$old_version" "$(sha256sum "$feed/cupola-$old_version-linux-x86_64.tar.gz" | cut -d' ' -f1)" > "$feed/stable.json"
  # 1.0.x was installed by the root install.sh of its time, kept as tests/fixtures/rust-host/install.sh.
  cp "$repo/tests/fixtures/rust-host/install.sh" "$feed/install.sh"
  rm -rf "$feed/stage"
  docker cp "$feed" "$box:/home/user/feed" >/dev/null && docker exec "$box" chown -R user:user /home/user/feed
  put "$box" "$tarball"
  {
    echo "== the box"; bx "$box" 'getconf GNU_LIBC_VERSION; . /etc/os-release; echo "$PRETTY_NAME"; command -v node || echo "no node on PATH"'
    echo "== the Rust release $old_version: install.sh from a loopback feed, init, service install"
    bx "$box" '(cd feed && nohup python3 -m http.server 8765 --bind 127.0.0.1 > /tmp/feed.log 2>&1 &) ; sleep 1;
      sh feed/install.sh --feed http://127.0.0.1:8765 && . ~/.profile && cupola init && cupola service install; echo "rust setup exit $?"'
  } > "$log" 2>&1
  cat "$log"
  expect "upgrade: the Rust release installed and runs as wonder.service" grep -q '^rust setup exit 0$' "$log"
  wait_healthz "$box" > /dev/null || fail "upgrade: the Rust host answers /healthz"
  {
    echo "== before"; bx "$box" 'cupola version; readlink -f ~/.local/bin/cupola ~/.local/bin/wonderd; grep ^ExecStart ~/.config/systemd/user/wonder.service; ls ~/.cupola; sha256sum ~/.cupola/wonder.sqlite3'
  } > "$out/upgrade-before.txt" 2>&1
  cat "$out/upgrade-before.txt"
  # The Rust release's own `cupola update`, offered this release from a feed. Its updater takes only an
  # archive with the Rust host's two programs (`cupola`, `wonderd`) at its top and accepts a restarted host
  # only when its supervisor is that `cupola` (crates/wonderd/src/headless/main.rs `unpack_release`, `runs`),
  # which a release that runs on Node cannot be. So it must refuse this archive and change nothing; the way
  # from 1.0.x on Linux is the one command below, the new release's install.sh.
  docker exec "$box" bash -c "mkdir -p /home/user/feed/new && cp '/home/user/$(basename "$tarball")' /home/user/feed/new/ && printf '{\"version\":\"%s\",\"artifacts\":{\"linux-x86_64\":{\"url\":\"%s\",\"sha256\":\"%s\"}}}\n' '$version' '$(basename "$tarball")' '$(sha256sum "$tarball" | cut -d' ' -f1)' > /home/user/feed/new/stable.json && chown -R user:user /home/user/feed/new"
  bx "$box" 'export WONDER_UPDATE_URL=http://127.0.0.1:8765/new; cupola update --check; cupola update --yes; echo "rust update exit $?"; cupola version;
    curl -sf -o /dev/null http://127.0.0.1:3777/healthz && echo "the Rust host still answers"' > "$out/upgrade-rust-update.txt" 2>&1
  cat "$out/upgrade-rust-update.txt"
  expect "upgrade: the Rust release's own cupola update is offered $version" grep -q "Cupola $version is available (this is $old_version)" "$out/upgrade-rust-update.txt"
  expect "upgrade: it refuses the archive (no Rust programs in it) and says nothing changed" grep -q 'The release has no `cupola`; nothing changed.' "$out/upgrade-rust-update.txt"
  expect "upgrade: after the refusal the Rust release still runs" bash -c "grep -q '^rust update exit 1$' '$out/upgrade-rust-update.txt' && grep -q '^cupola $old_version ' '$out/upgrade-rust-update.txt' && grep -q '^the Rust host still answers$' '$out/upgrade-rust-update.txt'"
  local upgrade_cmd
  upgrade_cmd="$(box_prefix "$box") bash -lc 'sha256sum ~/.cupola/wonder.sqlite3 > /tmp/old-store.sha256; tar -xzf $(basename "$tarball") && cd $name && ./install.sh'"
  echo "== pairing with the Rust host, upgrading, then the same device on the new host"
  driver "$box" --label "Upgrade phone" --upgrade "$upgrade_cmd" | tee "$out/upgrade-pair.txt"
  {
    echo "== after"
    bx "$box" 'cupola version; readlink -f ~/.local/bin/cupola; ls -la ~/.local/bin/; grep ^ExecStart ~/.config/systemd/user/wonder.service; systemctl --user is-active wonder.service;
      cat ~/.local/share/cupola/install.json; ls ~/.local/share/cupola/versions; cupola status'
    echo "== the old store is unchanged"; bx "$box" 'cat /tmp/old-store.sha256; sha256sum -c /tmp/old-store.sha256'
    echo "== the upgrade record (cupola_upgrade)"
    bx "$box" "~/.local/share/cupola/versions/$version/node/bin/node -e '
      const { DatabaseSync } = require(\"node:sqlite\");
      const db = new DatabaseSync(process.env.HOME + \"/.cupola/t3/userdata/statev2.sqlite\", { readOnly: true });
      const has = db.prepare(\"select count(*) as n from sqlite_master where name = ?\").get(\"cupola_upgrade\").n;
      console.log(\"cupola_upgrade rows:\", has ? JSON.stringify(db.prepare(\"select half, source, finished_at from cupola_upgrade\").all()) : \"no table\");'"
    echo "== host log after the upgrade"; bx "$box" 'grep -i -E "upgrade|migrat" ~/.cupola/logs/wonder.log | tail -10'
  } > "$out/upgrade-after.txt" 2>&1
  cat "$out/upgrade-after.txt"
  expect "upgrade: the pairing driver passed (session survives the upgrade)" grep -q '"failures":0' "$out/upgrade-pair.txt"
  expect "upgrade: cupola is this release" grep -q "^cupola $version (linux x86_64)" "$out/upgrade-after.txt"
  expect "upgrade: the same service (wonder.service) now runs the release's Node" grep -q "^ExecStart=\"/home/user/.local/share/cupola/versions/$version/node/bin/node\"" "$out/upgrade-after.txt"
  expect "upgrade: the service is active" grep -qx active "$out/upgrade-after.txt"
  expect "upgrade: the Rust release's wonderd link is gone and its folder is kept" bash -c "! grep -q ' wonderd -> ' '$out/upgrade-after.txt' && grep -qx '$old_version' '$out/upgrade-after.txt'"
  expect "upgrade: the receipt names the replaced release" grep -q "\"previous\": \"/home/user/.local/share/cupola/versions/$old_version/cupola\"" "$out/upgrade-after.txt"
  expect "upgrade: the old store's bytes are unchanged" grep -q 'wonder.sqlite3: OK' "$out/upgrade-after.txt"
  expect "upgrade: the migration ran (cupola_upgrade has the tables half)" grep -q 'cupola_upgrade rows: \[.*"half":"tables"' "$out/upgrade-after.txt"
  docker logs "$box" > "$out/upgrade-box-console.txt" 2>&1
  docker rm -f "$box" >/dev/null
}

[[ -z $only || $only == fresh ]] && fresh
[[ -z $only || $only == upgrade ]] && upgrade
echo "clean-box: $failures failed" | tee -a "$out/checks.txt"
exit $(( failures > 0 ))
