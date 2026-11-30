#!/usr/bin/env bash
# The link's one check: frozen install, typecheck (shipped code with DOM types
# only, then tests), the bun run and the headless Chromium run of the same cases.
set -euo pipefail
cd "$(dirname "$0")"
# The link is a member of the clients/chrome workspace: one lockfile, at its root.
(cd .. && bun install --frozen-lockfile)
# Idempotent; downloads Playwright's Chromium only when it is missing. System
# libraries come from `bunx playwright install --with-deps chromium` once per box.
bunx playwright install chromium
bunx tsc --noEmit -p tsconfig.src.json
bunx tsc --noEmit -p tsconfig.json
bun test tests/
bun run tests/browser/run.ts
