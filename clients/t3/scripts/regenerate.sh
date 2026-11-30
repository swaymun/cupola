#!/usr/bin/env bash
# Regenerates every generated root file from upstream/ (package.json, pnpm-workspace.yaml,
# pnpm-lock.yaml; with --toolchain also toolchain.json, which needs the network).
# scripts/t3-pull runs this after an import; run it by hand after changing cupola/*/package.json.
#
# Two resolutions: pnpm refuses a dependency patch that nothing installs, and which patches apply
# is only known once the lockfile exists. The first pass tolerates unused patches, the generator
# then drops them from pnpm-workspace.yaml, and the second pass must come out clean.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=toolchain.sh
source "$here/scripts/toolchain.sh"
t3_use_toolchain "$here/toolchain.json"
cd "$here"
toolchain=()
[ "${1:-}" = --toolchain ] && toolchain=(--toolchain)
node scripts/generate-workspace.ts --seed ${toolchain[@]+"${toolchain[@]}"}
if [ ${#toolchain[@]} -gt 0 ]; then t3_use_toolchain "$here/toolchain.json"; fi
pnpm install --lockfile-only --config.allowUnusedPatches=true
node scripts/generate-workspace.ts
pnpm install --lockfile-only
node scripts/generate-workspace.ts --check
node scripts/generate-workspace.ts --check-lock
