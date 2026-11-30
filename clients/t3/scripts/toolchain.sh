#!/usr/bin/env bash
# Sourced by check.sh and scripts/t3-pull: puts the pinned Node and pnpm on PATH.
#
# The versions and checksums come from toolchain.json, which scripts/generate-workspace.ts writes from
# upstream's own package.json (engines.node, packageManager), Node's published SHASUMS256.txt and the npm
# registry's integrity for pnpm. Both downloads are verified before use and unpacked under a user cache
# directory (CUPOLA_T3_TOOLS, default ~/.cache/cupola-t3), never system-wide.
# Reading toolchain.json needs python3 only (no Node exists yet at this point).

t3_toolchain_fail() { echo "clients/t3 toolchain: $*" >&2; return 1; }

t3_sha() {  # t3_sha ALGORITHM(256|512) FILE -> lowercase hex
  if command -v "sha${1}sum" >/dev/null 2>&1; then "sha${1}sum" "$2" | cut -d' ' -f1
  else shasum -a "$1" "$2" | cut -d' ' -f1; fi
}

t3_pin() {  # t3_pin TOOLCHAIN_JSON KEY... -> value
  python3 -I -c '
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2:]:
    value = value[key]
print(value)' "$@"
}

t3_use_toolchain() {  # t3_use_toolchain TOOLCHAIN_JSON
  local pins="$1" cache="${CUPOLA_T3_TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/cupola-t3}"
  local node_version pnpm_version platform
  node_version="$(t3_pin "$pins" node version)" || return 1
  pnpm_version="$(t3_pin "$pins" pnpm version)" || return 1
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) platform=linux-x64 ;;
    Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
    Darwin-arm64) platform=darwin-arm64 ;;
    Darwin-x86_64) platform=darwin-x64 ;;
    *) t3_toolchain_fail "no pinned Node for $(uname -s) $(uname -m)"; return 1 ;;
  esac

  local node_dir="$cache/node-v$node_version-$platform"
  if [ ! -x "$node_dir/bin/node" ]; then
    local want got tmp name="node-v$node_version-$platform.tar.xz"
    want="$(t3_pin "$pins" node sha256 "$platform")" || return 1
    tmp="$(mktemp -d)"
    echo "clients/t3: installing Node $node_version to $node_dir"
    curl -fsSL --retry 3 -o "$tmp/$name" "https://nodejs.org/dist/v$node_version/$name" \
      || { rm -rf "$tmp"; t3_toolchain_fail "could not download $name"; return 1; }
    got="$(t3_sha 256 "$tmp/$name")"
    if [ "$got" != "$want" ]; then
      rm -rf "$tmp"
      t3_toolchain_fail "$name has SHA-256 $got, expected $want (toolchain.json)"; return 1
    fi
    mkdir -p "$cache" "$tmp/out"
    tar -xJf "$tmp/$name" -C "$tmp/out" --strip-components=1 || { rm -rf "$tmp"; return 1; }
    rm -rf "$node_dir" && mv "$tmp/out" "$node_dir"
    rm -rf "$tmp"
  fi

  # pnpm 12 is a native binary published per platform as @pnpm/exe.<platform>; the `pnpm` package is a thin
  # wrapper that would otherwise fetch it by itself on first run. Both tarballs are verified here and the
  # binary is placed where the wrapper looks for an installed one, so nothing unverified is downloaded.
  local pnpm_dir="$cache/pnpm-$pnpm_version-$platform"
  local exe_dir="$pnpm_dir/node_modules/@pnpm/exe.$platform"
  if [ ! -x "$exe_dir/pnpm" ]; then
    local want got tmp part url
    tmp="$(mktemp -d)"
    echo "clients/t3: installing pnpm $pnpm_version to $pnpm_dir"
    mkdir -p "$tmp/wrapper" "$tmp/exe"
    for part in wrapper exe; do
      if [ "$part" = wrapper ]; then
        want="$(t3_pin "$pins" pnpm sha512)" || { rm -rf "$tmp"; return 1; }
        url="https://registry.npmjs.org/pnpm/-/pnpm-$pnpm_version.tgz"
      else
        want="$(t3_pin "$pins" pnpm exe "$platform")" || { rm -rf "$tmp"; return 1; }
        url="https://registry.npmjs.org/@pnpm/exe.$platform/-/exe.$platform-$pnpm_version.tgz"
      fi
      curl -fsSL --retry 3 -o "$tmp/$part.tgz" "$url" \
        || { rm -rf "$tmp"; t3_toolchain_fail "could not download $url"; return 1; }
      got="$(t3_sha 512 "$tmp/$part.tgz")"
      if [ "$got" != "$want" ]; then
        rm -rf "$tmp"
        t3_toolchain_fail "$url has SHA-512 $got, expected $want (toolchain.json)"; return 1
      fi
      tar -xzf "$tmp/$part.tgz" -C "$tmp/$part" --strip-components=1 || { rm -rf "$tmp"; return 1; }
    done
    mkdir -p "$cache" "$tmp/wrapper/node_modules/@pnpm"
    mv "$tmp/exe" "$tmp/wrapper/node_modules/@pnpm/exe.$platform"
    chmod 0755 "$tmp/wrapper/node_modules/@pnpm/exe.$platform/pnpm"
    rm -rf "$pnpm_dir" && mv "$tmp/wrapper" "$pnpm_dir"
    rm -rf "$tmp"
  fi

  # A shim keeps `pnpm` on PATH for child processes too.
  local shims="$cache/shims-node$node_version-pnpm$pnpm_version-$platform"
  if [ ! -x "$shims/pnpm" ]; then
    mkdir -p "$shims"
    printf '#!/bin/sh\nexec "%s" "$@"\n' "$exe_dir/pnpm" > "$shims/pnpm"
    chmod 0755 "$shims/pnpm"
  fi
  export PATH="$shims:$node_dir/bin:$PATH"
  # Keep corepack and pnpm's own version switching from fetching a different pnpm.
  export COREPACK_ENABLE_STRICT=0 npm_config_manage_package_manager_versions=false
  [ "$(node --version)" = "v$node_version" ] || { t3_toolchain_fail "node on PATH is $(node --version), not v$node_version"; return 1; }
  [ "$(pnpm --version)" = "$pnpm_version" ] || { t3_toolchain_fail "pnpm on PATH is $(pnpm --version), not $pnpm_version"; return 1; }
}
