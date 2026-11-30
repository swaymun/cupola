#!/bin/sh
# Installs this Cupola release for this user: no administrator rights, nothing downloaded.
# Every file is checked against SHA256SUMS before any of it runs; then the release's own Node runs
# lib/install.mjs (clients/t3/cupola/cli/src/install.ts). `./install.sh --help` lists the options.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
fail() { echo "install: $*" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || fail "this release is for Linux. Nothing installed."
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum (coreutils) is needed to check the release. Nothing installed."
(cd "$here" && sha256sum --quiet --strict -c SHA256SUMS) || fail "files differ from SHA256SUMS; download the release again. Nothing installed."
field() { sed -n "s/^  \"$1\": \"\\([^\"]*\\)\".*/\\1/p" "$here/release.json"; }
arch=$(field arch)
case "$(uname -m)" in
  x86_64) machine=x64 ;;
  aarch64|arm64) machine=arm64 ;;
  *) machine=$(uname -m) ;;
esac
[ "$machine" = "$arch" ] || fail "this release is for $arch; this computer is $(uname -m). Nothing installed."
needed=$(field requiredGlibc)
found=$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc //p')
[ -n "$found" ] || fail "Cupola needs Linux with glibc $needed or newer; this system's glibc was not found. Nothing installed."
[ "$(printf '%s\n%s\n' "$needed" "$found" | sort -V | head -n 1)" = "$needed" ] \
  || fail "this Linux is too old: Cupola needs glibc $needed or newer (found $found). Nothing installed."
exec "$here/node/bin/node" "$here/lib/install.mjs" "$here" "$@"
