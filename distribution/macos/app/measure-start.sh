#!/usr/bin/env bash
# Start time and memory of a staging Cupola.app (scripts/package-t3-mac.sh), on throwaway homes and data
# folders, loopback only:
#
#   distribution/macos/app/measure-start.sh .local/release/t3-mac/Cupola.app [RUNS]
#
# For each run: a new copy of the app and a new data folder ("first start": T3's database is created and
# migrated), then `cupola stop` and `cupola start` again on the same folder ("restart"). Both go through
# `cupola start` (LaunchServices opens the app, as the login service does). Prints, per start, seconds from
# the command to /healthz (Cupola's routes) and to CUPOLA_SERVER_READY (T3's server answering), and the
# host's resident memory once ready. The page cache is not dropped (that needs root): the first start of
# each copy reads files ditto just wrote, so these are warm-disk numbers; see the report for the limits.
set -euo pipefail
SOURCE=$(cd "$(dirname "${1:?Usage: measure-start.sh STAGING/Cupola.app [RUNS]}")" && pwd)/Cupola.app
RUNS=${2:-3}
PORT=${CUPOLA_ACCEPT_PORT:-3787}
now() { python3 -c 'import time; print(time.time())'; }
since() { python3 -c "print('%.2f' % ($(now) - $1))"; }

measure() {  # measure LABEL WORK
  local label=$1 work=$2 started ready healthz server rss
  local app="$work/Applications/Cupola.app" log="$work/data/logs/wonder.log"
  local before=0
  [[ -f $log ]] && before=$(grep -c CUPOLA_SERVER_READY "$log"; true)
  started=$(now)
  "$app/Contents/MacOS/cupola" start >/dev/null
  until curl -fsS -o /dev/null "http://127.0.0.1:$PORT/healthz" 2>/dev/null; do sleep 0.05; done
  healthz=$(since "$started")
  until [[ $(grep -c CUPOLA_SERVER_READY "$log" 2>/dev/null; true) -gt $before ]]; do sleep 0.05; done
  server=$(since "$started")
  sleep 1
  rss=$(ps -axo rss=,command= | grep -F "$app/Contents" | grep -v grep | awk '{sum += $1} END {printf "%.0f", sum / 1024}')
  printf '%-12s healthz %5ss  server ready %5ss  host memory %s MiB\n' "$label" "$healthz" "$server" "$rss"
  if [[ ${CUPOLA_MEASURE_PROCESSES:-0} == 1 ]]; then
    ps -axo rss=,command= | grep -F "$app/Contents" | grep -v -e grep -e sed | awk '{printf "    %6.0f MiB  %s %s %s\n", $1 / 1024, $2, $3, $4}' | sed "s|$app/Contents/||g"
  fi
}

version_started=$(now)
"$SOURCE/Contents/MacOS/cupola" version >/dev/null
echo "cupola --version (launcher + Node + CLI): $(since "$version_started") s"
for run in $(seq 1 "$RUNS"); do
  work=$(mktemp -d /tmp/cupola-measure-XXXXXX)
  export HOME="$work/home" WONDER_DATA_DIR="$work/data" PATH=/usr/bin:/bin:/usr/sbin:/sbin
  mkdir -p "$HOME" "$work/Applications"
  ditto "$SOURCE" "$work/Applications/Cupola.app"
  "$work/Applications/Cupola.app/Contents/MacOS/cupola" init --tunnel none --origin https://cupola-measure.invalid --listen "127.0.0.1:$PORT" >/dev/null
  measure "run $run first" "$work"
  "$work/Applications/Cupola.app/Contents/MacOS/cupola" stop >/dev/null
  measure "run $run again" "$work"
  "$work/Applications/Cupola.app/Contents/MacOS/cupola" stop >/dev/null
  rm -rf "$work"
done
echo "App: $(du -sk "$SOURCE" | cut -f1) KiB on disk, $(ditto -c -k --keepParent "$SOURCE" - | wc -c | tr -d ' ') bytes zipped"
