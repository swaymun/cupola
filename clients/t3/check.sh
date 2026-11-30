#!/usr/bin/env bash
# The one check entry point for clients/t3 (Cupola's fork of T3 Code's server). scripts/land runs it on a Boat box.
#
#   clients/t3/check.sh                  every step
#   clients/t3/check.sh --only A,B       only the named steps (for working on one; a land runs every step)
#   clients/t3/check.sh --keep-going     run the remaining steps after a failure (still exits nonzero)
#
# Steps, in order:
#   toolchain   the Node and pnpm upstream pins (toolchain.json), downloaded once, checksums verified
#   integrity   every file under upstream/ is upstream's blob at the imported commit, or produced by a
#               patch in patches/; anything else fails and is named (scripts/import-upstream.ts verify)
#   generated   package.json, pnpm-workspace.yaml and toolchain.json are what generate-workspace.ts writes
#   registry    cupola/server/src/modules.generated.ts is what generate-modules.ts writes from
#               cupola/modules/*/module.json (each validated; every canonical group has a module)
#   hygiene     scripts/check-port-hygiene: its self-test, then cupola/** for the shortcuts that fake a pass
#               (TODO, `as any`, @ts-ignore, empty catch, .skip/.only, a not-implemented throw, a long comment
#               excusing a workaround), the oracle scenario count against tests/oracle/test-count-baseline.json,
#               and changes to tests/oracle/** by a unit outside tests/oracle/lead-units.txt. Compared with
#               origin/main; on a land box forked at the candidate that comparison is vacuous, so scripts/land
#               also runs it on the Mac against the land's base
#   install     pnpm install --frozen-lockfile, then: no locked version upstream's own lockfile lacks
#               and clients/chrome's locked packages (bun install --frozen-lockfile), which
#               clients/chrome/link needs when cupola/oracle-replay is typechecked and run (needs bun)
#   typecheck   upstream's server and packages, and cupola/* (each package's own `typecheck` script)
#   browser     the headless Chromium build upstream's playwright-core pins, for T3's server-browser tests
#               (downloaded once by Playwright into the tool cache; Playwright publishes no checksum for it)
#   upstream    T3's own test suites, unchanged: apps/server and every package with a `test` script. They run
#               side by side, CUPOLA_T3_JOBS at a time (default: the CPUs, `nproc`); apps/server, which runs its
#               files one at a time, runs as CUPOLA_T3_SERVER_SHARDS (default CUPOLA_T3_JOBS) shards through
#               upstream's own weighted --shard sequencer, merged back into one `server` report. Every file runs
#               once. Measured on 4 CPUs (2026-11-29): 1446 s one suite at a time, 528 s side by side
#   phone-routes  only cupola/server/test/phoneRoutes.test.ts: tests/fixtures/phone-routes/host.json is what
#               the host serves (fails in seconds, naming CUPOLA_WRITE_PHONE_ROUTES=1). Runs after install, before
#               the long steps; scripts/preflight runs it when a diff touches clients/t3/cupola/**. The cupola
#               step still runs the whole suite, this test included; a new route stays a reviewed change.
#   cupola      our tests (cupola/*)
#   floor       scripts/check-port-hygiene --floor: the tests that ran in cupola's Vitest JSON reports
#               (passed or failed; not skipped or todo) against the baseline's cupolaTests
#   oracle      cupola/oracle-replay/oracle-replay --target ts --gate: the golden recordings of the retired
#               Rust host (tests/oracle) replayed against our entry; a group a module.json declares ported must replay
#               at 100% (minus tests/oracle/known-differences), unported groups are reported (needs bun)
#   schema      the phone's T3 contracts are current: schema/generate.ts --check (JSON Schema and Swift port)
#               and schema/record.ts --check (fixtures; replays T3's provider fixtures, about a minute)
#   report      counts per suite; fails on any failure not listed in known-failures.json
#
# Watchdog (upstream and cupola steps): a suite in which no test file or test has started or finished for
# CUPOLA_T3_IDLE_LIMIT seconds (default 480), or that is still running CUPOLA_T3_STEP_LIMIT seconds (default
# 4800) after its step began, is killed with exit 124 and the file and test it was running are printed; the step
# fails, and its FAILED line names the suite and why. Vitest's own per-test timeouts (upstream's, 60-120 s) cannot
# fire in a worker stuck in synchronous code. The idle limit is what bounds a hung test (about 8 min); the step
# limit is only a backstop below scripts/land's 2 h box, so a slow box (2026-11-29: a land box ran apps/server
# ~4.6x slower than a large one) fails nothing that is still making progress.
#
# Tests run with a bare environment: a throwaway HOME, a PATH of the pinned Node, pnpm and the system
# directories, no tokens from the caller, and T3's telemetry off. Reports, logs and the recorded
# server.getConfig exchange are left in clients/t3/.check/ (gitignored).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
only=""
keep_going=0
while [ $# -gt 0 ]; do
  case "$1" in
    --only) only=",$2,"; shift 2 ;;
    --only=*) only=",${1#--only=},"; shift ;;
    --keep-going) keep_going=1; shift ;;
    -h|--help) sed -n '2,/^[^#]/p' "${BASH_SOURCE[0]}" | sed -n 's/^# \{0,1\}//p'; exit 0 ;;
    *) echo "check.sh: unknown argument: $1 (use --only, --keep-going or --help)" >&2; exit 2 ;;
  esac
done

started=$(date +%s)
out="$here/.check"
failed_steps=()
fail_details=()  # why a step failed, when it can say more than its name (the watchdog's kills)
timings=()
reported=0

wants() { [ -z "$only" ] || [[ "$only" == *",$1,"* ]]; }

run_step() {  # run_step NAME FUNCTION
  wants "$1" || return 0
  local name="$1" begin status
  begin=$(date +%s)
  echo "== clients/t3: $name"
  "$2"; status=$?
  timings+=("$name $(( $(date +%s) - begin ))s")
  if [ "$status" -ne 0 ]; then
    echo "clients/t3 check FAILED in step $name (exit $status)" >&2
    failed_steps+=("$name")
    [ "$keep_going" = 1 ] || finish
  fi
}

finish() {
  local elapsed=$(( $(date +%s) - started ))
  echo "== clients/t3: summary"
  # Only this run's report: with --only a summary left by an earlier run would mislead.
  if [ "$reported" = 1 ] && [ -f "$out/summary.txt" ]; then cat "$out/summary.txt"; fi
  echo "step times: ${timings[*]:-none}"
  echo "duration: ${elapsed}s ($(( elapsed / 60 ))m $(( elapsed % 60 ))s)"
  if [ ${#failed_steps[@]} -gt 0 ]; then
    local steps="${failed_steps[*]}" IFS=';'
    echo "clients/t3: FAILED: $steps${fail_details[*]:+ (${fail_details[*]})}" >&2
    exit 1
  fi
  echo "clients/t3: all checks passed"
  exit 0
}

step_toolchain() {
  # shellcheck source=scripts/toolchain.sh
  source "$here/scripts/toolchain.sh" && t3_use_toolchain "$here/toolchain.json" || return 1
  echo "node $(node --version), pnpm $(pnpm --version)"
}

step_integrity() { (cd "$here" && node scripts/import-upstream.ts verify); }

step_generated() { (cd "$here" && node scripts/generate-workspace.ts --check); }

step_registry() { (cd "$here" && node scripts/generate-modules.ts --check); }
step_hygiene() {
  python3 "$here/../../scripts/check-port-hygiene" --self-test || return 1
  python3 "$here/../../scripts/check-port-hygiene"
}

# The executed-test floor: needs this run's reports from the cupola step.
step_floor() {
  python3 "$here/../../scripts/check-port-hygiene" --floor "$out/reports"
}

step_install() {
  (cd "$here" && pnpm install --frozen-lockfile) || return 1
  (cd "$here" && node scripts/generate-workspace.ts --check-lock) || return 1
  # cupola/oracle-replay is checked and run together with clients/chrome/link, a bun workspace of its own.
  "$here/cupola/oracle-replay/bin/link-deps"
}

# The members a step covers, one directory per line: upstream's server and packages, or ours.
members() {  # members upstream|cupola SCRIPT
  local dir
  if [ "$1" = upstream ]; then set -- "$2" "$here/upstream/apps/server" "$here"/upstream/packages/*
  else set -- "$2" "$here"/cupola/* "$here"/cupola/modules/*; fi
  local script="$1"; shift
  for dir in "$@"; do
    [ -f "$dir/package.json" ] || continue
    node -e 'process.exit(require(process.argv[1]).scripts?.[process.argv[2]] ? 0 : 1)' "$dir/package.json" "$script" \
      && echo "$dir"
  done
}

# Runs a member's own script. Always from this directory with a filter: upstream/ carries upstream's own
# pnpm-workspace.yaml, and pnpm started inside upstream/ would take that for the workspace root.
in_member() {  # in_member DIR SCRIPT [ARGS...]
  local dir="$1" script="$2"; shift 2
  (cd "$here" && pnpm --silent --filter "./${dir#"$here"/}" run "$script" "$@")
}

step_typecheck() {
  local dir failed=0 count=0
  while IFS= read -r dir; do
    count=$((count + 1))
    if ! in_member "$dir" typecheck > "$out/typecheck-$(basename "$dir").log" 2>&1; then
      failed=$((failed + 1))
      echo "typecheck FAILED: ${dir#"$here"/}" >&2
      cat "$out/typecheck-$(basename "$dir").log" >&2
    fi
  done < <(members upstream typecheck; members cupola typecheck)
  echo "typecheck: $count packages, $failed failed"
  [ "$failed" -eq 0 ] && [ "$count" -gt 0 ]
}

step_browser() {
  local exe
  export PLAYWRIGHT_BROWSERS_PATH="$tools/ms-playwright"
  exe="$(find "$PLAYWRIGHT_BROWSERS_PATH" -type f \( -name chrome-headless-shell -o -name headless_shell \) 2>/dev/null | head -1)"
  if [ -z "$exe" ]; then
    (cd "$here" && pnpm --silent --filter ./upstream/apps/server exec playwright-core install chromium-headless-shell) \
      > "$out/browser-install.log" 2>&1 || { cat "$out/browser-install.log" >&2; return 1; }
    exe="$(find "$PLAYWRIGHT_BROWSERS_PATH" -type f \( -name chrome-headless-shell -o -name headless_shell \) | head -1)"
  fi
  [ -n "$exe" ] || { echo "Playwright installed no headless Chromium under $PLAYWRIGHT_BROWSERS_PATH" >&2; return 1; }
  if [ "$(uname -s)" = Linux ] && ldd "$exe" 2>/dev/null | grep -q 'not found'; then
    if ! sudo -n true 2>/dev/null; then
      echo "headless Chromium lacks system libraries; run: pnpm --filter ./upstream/apps/server exec playwright-core install-deps chromium-headless-shell" >&2
      return 1
    fi
    echo "installing headless Chromium's system libraries with apt"
    (cd "$here" && sudo -n env PATH="$PATH" pnpm --silent --filter ./upstream/apps/server exec playwright-core install-deps chromium-headless-shell) || return 1
  fi
  echo "headless Chromium: ${exe#"$tools"/}"
}

# Runs one package's own `test` script in a bare environment and records its JSON report and exit code.
# Extra arguments go to Vitest (a shard's --shard=I/N). The progress reporter (cupola/check/progress-reporter.mjs)
# appends each file start, test start and file end to NAME.progress; a watchdog beside the run kills it, exit
# 124, when that file has not grown for $idle_limit seconds or the step's deadline passes, and prints what was
# running (Vitest's own per-test timeouts cannot fire in a worker that is stuck in synchronous code).
run_suite() {  # run_suite NAME DIR [VITEST ARGS...]
  local name="$1" dir="$2" home status begin pid dog
  shift 2
  home="$(mktemp -d "${TMPDIR:-/tmp}/cupola-t3-check-home.XXXXXX")"
  begin=$(date +%s)
  rm -f "$out/reports/$name.json" "$out/reports/$name.killed"
  : > "$out/reports/$name.progress"
  echo "$dir" > "$out/reports/$name.dir"
  (cd "$here" && exec env -i \
      PATH="$bare_path" HOME="$home" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" TERM=dumb NO_COLOR=1 \
      T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true \
      PLAYWRIGHT_BROWSERS_PATH="$tools/ms-playwright" \
      CUPOLA_T3_TRANSCRIPT_DIR="$out/transcripts" \
      CUPOLA_T3_PROGRESS="$out/reports/$name.progress" \
      pnpm --silent --filter "./${dir#"$here"/}" run test \
        --reporter=default --reporter=json --outputFile.json="$out/reports/$name.json" \
        --reporter="$here/cupola/check/progress-reporter.mjs" "$@" \
    ) > "$out/reports/$name.log" 2>&1 &
  pid=$!
  watchdog "$name" "$pid" &
  dog=$!
  wait "$pid"; status=$?
  kill "$dog" 2>/dev/null; wait "$dog" 2>/dev/null
  [ ! -f "$out/reports/$name.killed" ] || status=124
  echo "$status" > "$out/reports/$name.exit"
  rm -rf "$home"
  echo "  $name: exit $status in $(( $(date +%s) - begin ))s"
}

watchdog() {  # watchdog NAME PID: kills the suite's process tree when its progress log stalls or time runs out
  local name="$1" pid="$2" now size last_size=-1 last_change why
  last_change=$(date +%s)
  while sleep 5; do
    now=$(date +%s)
    size=$(wc -c < "$out/reports/$name.progress")
    if [ "$size" != "$last_size" ]; then last_size=$size; last_change=$now; fi
    if [ $((now - last_change)) -ge "$idle_limit" ]; then
      why="made no progress for ${idle_limit}s (nothing started or finished since $(date -d "@$last_change" +%T 2>/dev/null || echo "$last_change"))"
    elif [ "$now" -ge "$deadline" ]; then why="was still running at the step's deadline (${step_limit}s)"
    else continue; fi
    # The FAILED line's reason: why, and the files (or tests) that were running, without the explanations.
    echo "$why, running $(running_tests "$out/reports/$name.progress" | sed 's/ (no test start.*//; s/ (Vitest was.*//' | paste -sd ',' -)" \
      > "$out/reports/$name.killed"
    {
      echo "clients/t3 watchdog: $name $why; killed it (exit 124). Running when killed:"
      running_tests "$out/reports/$name.progress" | sed 's/^/  /'
      echo "  box when killed: $(box_shape)"
      echo "  (log: ${out#"$here"/}/reports/$name.log)"
    } | tee -a "$out/reports/$name.log" >&2
    kill_tree "$pid" TERM; sleep 10; kill_tree "$pid" KILL
    return
  done
}

# The files a progress log shows started and not finished, each with the last test it started.
running_tests() {  # running_tests PROGRESS
  awk '$1 == "start" { open[$2] = 1; last[$2] = ""; order[++n] = $2 }
       $1 == "test"  { line = $0; sub(/^test /, "", line); last[$2] = line }
       $1 == "done"  { delete open[$2] }
       END { for (i = 1; i <= n; i++) if (order[i] in open) { f = order[i]; delete open[f]
               print (last[f] == "" ? f " (no test start reported yet: collecting it, in a hook, or its worker is blocked)" : last[f]) ; shown = 1 }
             if (!shown) print "no test file had started (Vitest was starting up or collecting)" }' "$1"
}

# CPUs, memory and load, so a land log shows the box a slow or killed run had.
box_shape() {
  local mem avail
  mem=$(awk '/^MemTotal:/ { printf "%.1f", $2 / 1048576 }' /proc/meminfo 2>/dev/null)
  avail=$(awk '/^MemAvailable:/ { printf "%.1f", $2 / 1048576 }' /proc/meminfo 2>/dev/null)
  echo "$cores CPUs, ${mem:-?} GB RAM (${avail:-?} GB available), load $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo '?')"
}

kill_tree() {  # kill_tree PID SIGNAL: the process and every descendant (pnpm, Vitest, its workers, their children)
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$child" "$2"; done
  kill -"$2" "$1" 2>/dev/null || true
}

# apps/server runs its files one at a time (upstream's fileParallelism: false) and ships a weighted --shard
# sequencer, so its CI splits it across machines. Here it runs as $server_shards shard processes beside the
# package suites, at most $jobs suites at a time, heaviest first; the shards' reports are merged back into one
# `server` suite for the report step. Every file still runs exactly once, each shard still one file at a time.
step_upstream() {
  local dir name i server="" running=0 queue=() spec
  deadline=$(( $(date +%s) + step_limit ))
  rm -rf "$out/reports/shards" "$out/reports"/server.shard-*  # an earlier run's shards are not this run's
  while IFS= read -r dir; do
    if [ "$dir" = "$here/upstream/apps/server" ] && [ "$server_shards" -gt 1 ]; then
      server="$dir"
      for ((i = 1; i <= server_shards; i++)); do queue+=("server.shard-$i|$dir|--shard=$i/$server_shards"); done
    else
      queue+=("$(basename "$dir")|$dir|")
    fi
  done < <(members upstream test)
  echo "upstream: ${#queue[@]} suite runs, $jobs at a time (apps/server in $server_shards shards); box: $(box_shape)"
  for spec in "${queue[@]}"; do
    while [ "$running" -ge "$jobs" ]; do wait -n; running=$((running - 1)); done
    IFS='|' read -r name dir i <<< "$spec"
    if [ "$jobs" -le 1 ]; then run_suite "$name" "$dir" ${i:+"$i"}; continue; fi
    run_suite "$name" "$dir" ${i:+"$i"} &
    running=$((running + 1))
  done
  wait
  [ -z "$server" ] || merge_shards server "$server" "$server_shards"
  killed_suites upstream  # the report step judges the rest against known-failures.json
}

# Fails the step when the watchdog killed one of its suites (upstream: not cupola-*; cupola: cupola-*): the
# suite's report is missing or partial, so nothing else may pass it.
killed_suites() {  # killed_suites upstream|cupola
  local file name killed=""
  for file in "$out/reports"/*.killed "$out/reports/shards"/*.killed; do
    [ -e "$file" ] || continue
    name="$(basename "$file" .killed)"
    if [ "$1" = cupola ]; then [[ "$name" == cupola-* ]] || continue; else [[ "$name" != cupola-* ]] || continue; fi
    killed+="$name "
    fail_details+=("watchdog killed $name: it $(cat "$file")")
  done
  [ -z "$killed" ] || { echo "the watchdog killed: $killed(see the messages above)" >&2; return 1; }
}

# One suite from its shards: one report (cupola/check/merge-reports.mjs), the worst exit code, the logs in order.
merge_shards() {  # merge_shards NAME DIR COUNT
  local name="$1" dir="$2" count="$3" i status=0 code reports=()
  mkdir -p "$out/reports/shards"
  for ((i = 1; i <= count; i++)); do
    code=$(cat "$out/reports/$name.shard-$i.exit")
    [ "$code" -gt "$status" ] && status=$code
    { echo "== shard $i/$count (exit $code)"; cat "$out/reports/$name.shard-$i.log"; } >> "$out/reports/shards/$name.log"
    mv "$out/reports/$name.shard-$i".* "$out/reports/shards/"
    [ -f "$out/reports/shards/$name.shard-$i.json" ] && reports+=("$out/reports/shards/$name.shard-$i.json")
  done
  mv "$out/reports/shards/$name.log" "$out/reports/$name.log"
  echo "$dir" > "$out/reports/$name.dir"
  rm -f "$out/reports/$name.json"
  # Only a complete set of shard reports becomes the suite's report. A partial merge must not: a known failure
  # in the shards that did report would explain the nonzero exit and the missing files would pass unseen. It is
  # kept as shards/NAME.partial.json, and without NAME.json the report step fails the suite.
  if [ "${#reports[@]}" -eq "$count" ]; then
    node "$here/cupola/check/merge-reports.mjs" "$out/reports/$name.json" "${reports[@]}" || status=1
  else
    [ "$status" -ne 0 ] || status=1
    [ "${#reports[@]}" -eq 0 ] || node "$here/cupola/check/merge-reports.mjs" "$out/reports/shards/$name.partial.json" "${reports[@]}"
    echo "$name: $(( count - ${#reports[@]} )) of $count shards wrote no report" | tee -a "$out/reports/$name.log" >&2
  fi
  echo "$status" > "$out/reports/$name.exit"
  echo "  $name: $count shards merged, exit $status"
}

# Just the host.json staleness test, bare like the suites, so a worker finds a stale snapshot in seconds.
step_phone_routes() {
  local home status
  [ -d "$here/node_modules" ] || { echo "phone-routes: no node_modules; run: clients/t3/check.sh --only install,phone-routes" >&2; return 1; }
  home="$(mktemp -d "${TMPDIR:-/tmp}/cupola-t3-check-home.XXXXXX")"
  (cd "$here" && env -i \
      PATH="$bare_path" HOME="$home" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" TERM=dumb NO_COLOR=1 \
      T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true \
      CUPOLA_WRITE_PHONE_ROUTES="${CUPOLA_WRITE_PHONE_ROUTES:-}" \
      pnpm --silent --filter ./cupola/server exec vp test run test/phoneRoutes.test.ts) \
    > "$out/phone-routes.log" 2>&1
  status=$?
  rm -rf "$home"
  if [ "$status" -ne 0 ]; then
    cat "$out/phone-routes.log" >&2
    echo "phone-routes: the host's routes changed. If the new route is intended, regenerate the snapshot and review the diff:" >&2
    echo "  CUPOLA_WRITE_PHONE_ROUTES=1 clients/t3/check.sh --only phone-routes   (install first: --only install,phone-routes; then scripts/check-phone-routes)" >&2
  fi
  return "$status"
}

step_cupola() {
  local dir
  rm -f "$out/reports"/cupola-*  # the floor counts this run's suites only (and the watchdog judges only them)
  deadline=$(( $(date +%s) + step_limit ))
  while IFS= read -r dir; do
    run_suite "cupola-$(basename "$dir")" "$dir"
  done < <(members cupola test)
  killed_suites cupola
}

# The differential gate. Bare environment like the test suites; the replay starts our entry with the pinned Node.
step_oracle() {
  local bun home status
  bun="$(command -v bun)" || { echo "the oracle replay needs bun (Boat boxes have it): https://bun.sh" >&2; return 1; }
  home="$(mktemp -d "${TMPDIR:-/tmp}/cupola-t3-check-home.XXXXXX")"
  (cd "$here" && env -i \
      PATH="$bare_path:$(dirname "$bun")" HOME="$home" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" TERM=dumb NO_COLOR=1 \
      T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true \
      CUPOLA_ORACLE_NODE="$(command -v node)" \
      "$here/cupola/oracle-replay/oracle-replay" --target ts --gate --work "$out/oracle-replay/ts" \
    ) > "$out/oracle-replay.log" 2>&1
  status=$?
  rm -rf "$home"
  # The per-scenario table is in the log; the per-group table and the verdict are shown here.
  if [ "$status" -eq 0 ]; then sed -n '/^group  /,$p' "$out/oracle-replay.log"; else
    cat "$out/oracle-replay.log" >&2
    # A host that went away mid-scenario ("Unable to connect", 2026-11-29): was the box out of memory?
    { echo "oracle: box after the replay: $(box_shape)"
      sudo -n dmesg 2>/dev/null | grep -iE 'out of memory|oom-kill|killed process' | tail -5 | sed 's/^/oracle: kernel: /'
    } >&2
  fi
  echo "oracle replay log: ${out#"$here"/}/oracle-replay.log"
  return "$status"
}

# The recorder replays T3's harnesses, which read the home directory (agent settings, skills) and leave
# temporary workspaces behind; like the suites it runs bare, with its own HOME and TMPDIR, removed after.
step_schema() {
  local home tmp status
  home="$(mktemp -d "${TMPDIR:-/tmp}/cupola-t3-check-home.XXXXXX")"
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/cupola-t3-check-tmp.XXXXXX")"
  (cd "$here" && env -i \
      PATH="$bare_path" HOME="$home" TMPDIR="$tmp" LANG="${LANG:-C.UTF-8}" TERM=dumb NO_COLOR=1 \
      T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true \
      bash -c 'node schema/generate.ts --check && node schema/record.ts --check')
  status=$?
  rm -rf "$home" "$tmp"
  return "$status"
}

step_report() {
  reported=1
  (cd "$here" && node scripts/test-report.ts "$out/reports" --write-summary "$out/summary.txt") > /dev/null
}

mkdir -p "$out"
if wants upstream && wants cupola; then rm -rf "$out/reports" "$out/transcripts" "$out/summary.txt"; fi
mkdir -p "$out/reports"

# The toolchain is needed by every later step, whatever --only says.
only_saved="$only"; only=""
run_step toolchain step_toolchain
only="$only_saved"
[ ${#failed_steps[@]} -eq 0 ] || finish
tools="${CUPOLA_T3_TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/cupola-t3}"
bare_path="$(dirname "$(command -v pnpm)"):$(dirname "$(command -v node)"):/usr/bin:/bin"
# The test steps' parallelism and watchdog (see step_upstream and run_suite). A land box is Boat's large (8 vCPU), or default (4).
cores="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
jobs="${CUPOLA_T3_JOBS:-$cores}"
server_shards="${CUPOLA_T3_SERVER_SHARDS:-$jobs}"
idle_limit="${CUPOLA_T3_IDLE_LIMIT:-480}"     # a suite with no file or test starting this long is stuck
step_limit="${CUPOLA_T3_STEP_LIMIT:-4800}"    # backstop for the upstream or cupola step as a whole
deadline=0
# `wait -n` (bash 4.3) runs suites side by side; an older bash (macOS's /bin/bash 3.2) runs them in turn.
if [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 3 ]; }; then
  jobs=1
fi

run_step integrity step_integrity
run_step generated step_generated
run_step registry step_registry
run_step hygiene step_hygiene
run_step install step_install
run_step phone-routes step_phone_routes
run_step typecheck step_typecheck
if wants upstream; then only_saved="$only"; only=""; run_step browser step_browser; only="$only_saved"; fi
run_step upstream step_upstream
run_step cupola step_cupola
if wants cupola; then only_saved="$only"; only=""; run_step floor step_floor; only="$only_saved"; fi
run_step oracle step_oracle
run_step schema step_schema
run_step report step_report
finish
