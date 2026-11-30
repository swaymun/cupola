#!/usr/bin/env bash
# The one check entry point for clients/chrome (Cupola for Chrome). scripts/land runs it on a Boat box.
#
#   clients/chrome/check.sh             typecheck and tests, headless
#   clients/chrome/check.sh --browser   also install Chromium if missing, build the extension and run its
#                                       browser tests (`bun run test:browser`; not part of land)
#
# 0. clients/t3 installed (`clients/t3/check.sh --only install`, pinned Node and pnpm): the extension's
#    pages are built from clients/t3/upstream/apps/web with its dependencies, and the browser tests run a
#    throwaway Cupola host from clients/t3/cupola/server (tests/browser/tsHost.ts) with the pinned Node.
# 1. clients/chrome/package.json (the bun workspace root): bun install --frozen-lockfile, then bun run check.
# 2. Each immediate subdirectory with its own check.sh, in that directory: self-contained ones (drive/) and
#    workspace members that keep one (link/: its two typechecks, bun tests and headless Chromium run are
#    not part of the root `check` script, so skipping it would drop them).
# Stops at the first failure and names the directory. With nothing to check it says so and exits 0.
# Bun is pinned (version and SHA-256) and installed under a user cache directory when missing, never system-wide.
set -euo pipefail

BUN_VERSION=1.4.4
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
browser=0
for arg in "$@"; do
  case "$arg" in
    --browser) browser=1 ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "check.sh: unknown argument: $arg (use --browser or --help)" >&2; exit 2 ;;
  esac
done

# Immediate subdirectories that own a check.sh, in name order.
subchecks=()
for script in "$here"/*/check.sh; do
  [ -f "$script" ] && subchecks+=("$(basename "$(dirname "$script")")")
done

if [ ! -f "$here/package.json" ] && [ ${#subchecks[@]} -eq 0 ]; then
  echo "clients/chrome: nothing to check yet (no package.json and no subdirectory check.sh)"
  exit 0
fi

fail() {  # fail DIRECTORY EXIT_CODE WHAT
  echo "clients/chrome check FAILED in $1: $3 (exit $2)" >&2
  exit "$2"
}

ensure_bun() {
  if command -v bun >/dev/null 2>&1 && [ "$(bun --version)" = "$BUN_VERSION" ]; then
    return
  fi
  local dir="${CUPOLA_CHROME_TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/cupola-chrome}/bun-$BUN_VERSION"
  if [ ! -x "$dir/bun" ]; then
    local asset sum
    case "$(uname -s)-$(uname -m)" in
      Linux-x86_64)  asset=bun-linux-x64-baseline; sum=e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76 ;;
      Linux-aarch64|Linux-arm64) asset=bun-linux-aarch64; sum=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e ;;
      Darwin-arm64)  asset=bun-darwin-aarch64; sum=c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510 ;;
      Darwin-x86_64) asset=bun-darwin-x64; sum=50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e ;;
      *) echo "clients/chrome: no pinned bun for $(uname -s) $(uname -m)" >&2; exit 1 ;;
    esac
    local tmp
    tmp="$(mktemp -d)"
    echo "clients/chrome: installing bun $BUN_VERSION to $dir"
    curl -fsSL --retry 3 -o "$tmp/bun.zip" \
      "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$asset.zip"
    local got
    if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$tmp/bun.zip" | cut -d' ' -f1)"
    else got="$(shasum -a 256 "$tmp/bun.zip" | cut -d' ' -f1)"; fi
    if [ "$got" != "$sum" ]; then
      rm -rf "$tmp"
      echo "clients/chrome: bun $BUN_VERSION download for $asset has SHA-256 $got, expected $sum" >&2
      exit 1
    fi
    if command -v unzip >/dev/null 2>&1; then unzip -q "$tmp/bun.zip" -d "$tmp"
    else python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$tmp/bun.zip" "$tmp"; fi
    mkdir -p "$dir"
    install -m 0755 "$tmp/$asset/bun" "$dir/bun"
    rm -rf "$tmp"
  fi
  export PATH="$dir:$PATH"
}

has_script() {  # has_script DIR NAME: the package.json in DIR defines script NAME
  (cd "$1" && bun -e 'process.exit(require("./package.json").scripts?.[process.argv[1]] ? 0 : 1)' "$2")
}

# Linux system tools a sub-check calls but a fresh box lacks (drive runs headed Chrome under xvfb-run). Installed
# with apt through passwordless sudo when missing; without sudo the check fails here and names the package.
ensure_linux_tools() {
  [ "$(uname -s)" = Linux ] || return 0
  local name missing=()
  for name in ${subchecks[@]+"${subchecks[@]}"}; do
    if grep -q 'xvfb-run' "$here/$name/check.sh" && ! command -v xvfb-run >/dev/null 2>&1; then
      missing=(xvfb); break
    fi
  done
  [ ${#missing[@]} -eq 0 ] && return 0
  if ! command -v apt-get >/dev/null 2>&1 || ! sudo -n true 2>/dev/null; then
    echo "clients/chrome: needs ${missing[*]} (xvfb-run); install it, e.g. sudo apt-get install -y ${missing[*]}" >&2
    exit 1
  fi
  echo "clients/chrome: installing ${missing[*]} with apt"
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" >/dev/null 2>&1 || {
    sudo -n apt-get update -qq >/dev/null 2>&1
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" >/dev/null
  } || fail clients/chrome $? "apt-get install ${missing[*]}"
}

# Playwright's Chromium for the root workspace's pinned Playwright: downloaded when missing (a no-op when
# present). On Linux, when the downloaded browser lacks system libraries, they are installed with apt through
# passwordless sudo; without sudo the check fails here and says what to run.
ensure_chromium() {
  (cd "$here" && bunx playwright install chromium) || fail clients/chrome $? "playwright install chromium"
  [ "$(uname -s)" = Linux ] || return 0
  local exe
  exe="$(cd "$here" && bun -e 'console.log(require("@playwright/test").chromium.executablePath())')" \
    || fail clients/chrome $? "locating Playwright's Chromium"
  if ldd "$exe" 2>/dev/null | grep -q 'not found'; then
    if ! sudo -n true 2>/dev/null; then
      echo "clients/chrome: Chromium lacks system libraries; run: bunx playwright install --with-deps chromium" >&2
      exit 1
    fi
    echo "clients/chrome: installing Chromium's system libraries with apt"
    (cd "$here" && bunx playwright install --with-deps chromium) \
      || fail clients/chrome $? "playwright install --with-deps chromium"
  fi
}

# The extension builds from clients/t3's web app and its tests start clients/t3's host: install it, and
# put its pinned Node and pnpm first on PATH (CUPOLA_T3_NODE names that Node to the browser tests).
ensure_t3() {
  local t3="$here/../t3"
  echo "== clients/t3: install (the web app the extension is built from, and the test host)"
  bash "$t3/check.sh" --only install || fail clients/t3 $? "clients/t3/check.sh --only install"
  # shellcheck source=../t3/scripts/toolchain.sh
  source "$t3/scripts/toolchain.sh" && t3_use_toolchain "$t3/toolchain.json" >/dev/null \
    || fail clients/t3 $? "clients/t3 toolchain"
  export CUPOLA_T3_NODE
  CUPOLA_T3_NODE="$(command -v node)"
}

ensure_bun
ensure_linux_tools
ensure_t3

# Root workspace members' top-level directories ("extension", "upstream/packages/*" -> upstream): the root check covers them.
members=()
if [ -f "$here/package.json" ]; then
  while IFS= read -r pattern; do
    [ -n "$pattern" ] && members+=("${pattern%%/*}")
  done < <(cd "$here" && bun -e '
    const w = require("./package.json").workspaces ?? [];
    for (const p of Array.isArray(w) ? w : (w.packages ?? [])) console.log(p.replace(/^\.\//, ""));')

  echo "== clients/chrome: bun install --frozen-lockfile && bun run check"
  (cd "$here" && bun install --frozen-lockfile) || fail clients/chrome $? "bun install --frozen-lockfile"
  (cd "$here" && bun run check) || fail clients/chrome $? "bun run check"
  if [ "$browser" = 1 ] && has_script "$here" test:browser; then
    echo "== clients/chrome: Chromium, bun run build, bun run test:browser"
    ensure_chromium
    if has_script "$here" build; then
      (cd "$here" && bun run build) || fail clients/chrome $? "bun run build"
    fi
    (cd "$here" && bun run test:browser) || fail clients/chrome $? "bun run test:browser"
  fi
fi

is_member() {
  local name="$1" first
  for first in ${members[@]+"${members[@]}"}; do
    # shellcheck disable=SC2053  # the workspace pattern is a glob on purpose
    [[ "$name" == $first ]] && return 0
  done
  return 1
}

for name in ${subchecks[@]+"${subchecks[@]}"}; do
  # A workspace member that keeps a check.sh has checks the root `check` script does not run, so it runs too.
  # Its check.sh is the whole of its check: no extra test:browser pass for a member (the root's ran above).
  if is_member "$name"; then
    echo "== clients/chrome/$name: check.sh (workspace member with its own checks)"
    (cd "$here/$name" && bash ./check.sh) || fail "clients/chrome/$name" $? "check.sh"
    continue
  fi
  echo "== clients/chrome/$name: check.sh"
  (cd "$here/$name" && bash ./check.sh) || fail "clients/chrome/$name" $? "check.sh"
  if [ "$browser" = 1 ] && [ -f "$here/$name/package.json" ] && has_script "$here/$name" test:browser; then
    (cd "$here/$name" && bun run test:browser) || fail "clients/chrome/$name" $? "bun run test:browser"
  fi
done

echo "clients/chrome: all checks passed"
