#!/usr/bin/env bash
# Rebuilds statev2.sqlite and VERSION beside this file with the T3 Code of an older checkout of this
# repository (the tree before a pull): build.sh <checkout>. That checkout's own home builder
# (cupola/migrate/test/support/t3home-cli.ts) replays T3's test provider into a throwaway home.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
old="${1:?usage: build.sh <checkout of this repository at the previous pin>}"
workspace="$old/clients/t3"
[ -f "$workspace/upstream.json" ] || { echo "build.sh: $old has no clients/t3/upstream.json" >&2; exit 2; }
case "$(cd "$old" && pwd)/" in "$(cd "$here/../../../../../../.." && pwd)"/) echo "build.sh: pass the older checkout, not this one" >&2; exit 2 ;; esac

# shellcheck source=../../../../../scripts/toolchain.sh
source "$workspace/scripts/toolchain.sh"
t3_use_toolchain "$workspace/toolchain.json"
(cd "$workspace" && pnpm install --frozen-lockfile >/dev/null)

scratch="$(mktemp -d "${TMPDIR:-/tmp}/cupola-t3-previous.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
HOME="$scratch" T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true \
  node "$workspace/cupola/migrate/test/support/t3home-cli.ts" build "$scratch/.t3" \
    multi_turn/codex multi_turn/claudeAgent subagent_v2/codex kiro_fork_from_turn/kiro >/dev/null

database="$scratch/.t3/userdata/statev2.sqlite"
[ ! -s "$database-wal" ] || { echo "build.sh: $database-wal is not empty; the home was not closed" >&2; exit 1; }
cp "$database" "$here/statev2.sqlite"
python3 -I - "$workspace/upstream.json" "$here/statev2.sqlite" > "$here/VERSION" <<'PY'
import json, sqlite3, sys
pin = json.load(open(sys.argv[1]))
count, newest = sqlite3.connect(f"file:{sys.argv[2]}?immutable=1", uri=True).execute(
    "SELECT COUNT(*), MAX(migration_id) FROM effect_sql_migrations").fetchone()
print(pin["tag"], pin["commit"])
print(f"{count} migrations, newest {newest}")
PY
cat "$here/VERSION"
