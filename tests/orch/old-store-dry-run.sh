#!/bin/sh
# A store written by an older scripts/orch must load in this one: build it with OLD_ORCH (a checkout of the base
# commit), then dry-run, render and steer it with this checkout's orch. No worker, model or network is started.
#   git worktree add --detach /tmp/orch-base origin/main
#   tests/orch/old-store-dry-run.sh /tmp/orch-base/scripts/orch
set -eu
OLD=${1:?usage: old-store-dry-run.sh /path/to/older/scripts/orch}
NEW=$(cd "$(dirname "$0")/../.." && pwd)/scripts/orch
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export HOME="$TMP/home" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
mkdir "$HOME"
git init -q --bare -b main "$TMP/origin.git"
git clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
cd "$TMP/repo"
echo one > a.txt && git add a.txt && git commit -qm base && git push -q origin HEAD:main
S="$TMP/store"
python3 "$OLD" init "$S" >/dev/null
python3 "$OLD" config "$S" usage_guard=0 worker_route=local land_holds_builders=1 >/dev/null
for id in landed open held; do
  for f in GOAL SCOPE CONTEXT ACCEPTANCE VERIFY TIMEBOX FORBIDDEN REPORT; do echo "$f: old store"; done > "$S/briefs/$id.md"
  python3 "$OLD" unit add "$S" "$id" --role docs --title "old $id" --files "$id.txt" --host local >/dev/null
done
python3 "$OLD" unit set "$S" landed state=merged >/dev/null
python3 "$OLD" unit set "$S" held state=blocked >/dev/null
echo '{"jobs": {}, "seen": [], "warnings": {}, "progress": {}, "retry": {}, "drain": null}' > "$S/run-state.json"
echo "old header has no wave column: $(head -1 "$S/units.tsv" | tr '\t' '\n' | grep -c '^wave$' || true) matches"
echo '$ orch run STORE --dry-run --once'; python3 "$NEW" run "$S" --dry-run --once | sed "s#$S#STORE#g"
echo '$ orch status STORE'; python3 "$NEW" status "$S"
echo '$ orch status-page STORE --embed'; python3 "$NEW" status-page "$S" --embed | sed "s#$S#STORE#g"
echo '$ orch config STORE land_holds_builders=0'; python3 "$NEW" config "$S" land_holds_builders=0 | grep land_holds
echo '$ orch wave cutover STORE next'; python3 "$NEW" wave cutover "$S" next
echo '$ orch run STORE --dry-run --once'; python3 "$NEW" run "$S" --dry-run --once | sed "s#$S#STORE#g"
echo "units.tsv now: $(cut -f1,4 "$S/units.tsv" | tr '\t' '=' | tr '\n' ' ')"
echo "OLD STORE: loaded, dry-ran and cut over"
