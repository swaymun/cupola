#!/usr/bin/env bash
# Builds Cupola's Linux release (the TypeScript host, T3's server, pinned Node) for x64 and arm64.
# Local output only; nothing is published or signed. How it is laid out and checked:
# clients/t3/cupola/cli/PACKAGING.md.
#
#   scripts/release-t3-linux.sh VERSION [--arch x64|arm64 ...]     both architectures by default
#
# Writes .local/release/t3-linux-VERSION/cupola-VERSION-linux-<arch>.tar.gz, its .sha256, the feed fragment
# linux-<x86_64|aarch64>.json (scripts/prepare-cli-feed.py), and
# <name>.elf.json (every ELF file, its architecture, the glibc and libraries it needs). Runs on a Debian
# or Ubuntu box with curl, xz, readelf, git, patchelf and dpkg-deb: the JavaScript is
# architecture-independent; Node, the native packages and libatomic are downloaded prebuilt for each
# architecture and checked (toolchain.json, pnpm-lock.yaml, pack/native-libraries.json), so no compiler
# runs and no package install script runs. Native code must need glibc 2.35 or older (Ubuntu 22.04).
#
# The last step unpacks this box's own architecture's archive and starts its host on a throwaway data folder
# and a free loopback port until it is ready, then stops it (clients/t3/cupola/cli/pack/startCheck.ts): a
# release whose host does not start fails the build with the host's own error. The JavaScript is the same
# in every architecture's archive, so one start covers it; a build without this box's architecture fails,
# because nothing could be started.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -s) == Linux ]] || { echo 'Build on Linux' >&2; exit 2; }
VERSION=${1:?Usage: release-t3-linux.sh VERSION [--arch x64|arm64 ...]}
[[ "$VERSION" =~ ^[0-9][A-Za-z0-9.+-]{0,63}$ ]] || { echo 'Invalid version' >&2; exit 2; }
shift
ARCHES=()
while (( $# )); do
  case "$1" in
    --arch) [[ ${2:-} == x64 || ${2:-} == arm64 ]] || { echo '--arch takes x64 or arm64' >&2; exit 2; }; ARCHES+=(--arch "$2"); shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
(( ${#ARCHES[@]} )) || ARCHES=(--arch x64 --arch arm64)
# A release comes from a committed checkout; CUPOLA_RELEASE_ALLOW_DIRTY=1 builds a test archive, and
# release.json then says `"dirty": true`.
if [[ -n $(git status --porcelain) && ${CUPOLA_RELEASE_ALLOW_DIRTY:-} != 1 ]]; then
  echo 'Release from a clean committed checkout (CUPOLA_RELEASE_ALLOW_DIRTY=1 for a test build)' >&2; exit 2
fi
for tool in curl xz readelf git tar gzip patchelf dpkg-deb; do
  command -v "$tool" >/dev/null || { echo "release-t3-linux.sh needs $tool" >&2; exit 2; }
done
OUT=.local/release/t3-linux-$VERSION
mkdir -p "$OUT"
# The Node and pnpm T3 pins (clients/t3/toolchain.json), checksums verified, then the frozen install.
# shellcheck source=clients/t3/scripts/toolchain.sh
source clients/t3/scripts/toolchain.sh
t3_use_toolchain clients/t3/toolchain.json
(cd clients/t3 && pnpm install --frozen-lockfile) > "$OUT/install.log" 2>&1 || { tail -40 "$OUT/install.log" >&2; exit 1; }
{ git rev-parse HEAD; node --version; pnpm --version; } > "$OUT/toolchain.txt"
export T3CODE_TELEMETRY_ENABLED=false T3CODE_OTEL_SDK_DISABLED=true
node clients/t3/cupola/cli/pack/build.ts --version "$VERSION" "${ARCHES[@]}" --out "$OUT"
# A feed fragment per archive (linux-x86_64.json, linux-aarch64.json), the feed's names for the targets:
# scripts/prepare-cli-feed.py assembles them into stable.json and versions/<v>.json for root install.sh.
for (( i = 1; i < ${#ARCHES[@]}; i += 2 )); do
  case ${ARCHES[i]} in x64) target=linux-x86_64 ;; arm64) target=linux-aarch64 ;; esac
  archive=cupola-$VERSION-linux-${ARCHES[i]}.tar.gz
  printf '{\n  "version": "%s",\n  "artifacts": {\n    "%s": {\n      "url": "%s",\n      "sha256": "%s"\n    }\n  }\n}\n' \
    "$VERSION" "$target" "$archive" "$(cut -d' ' -f1 "$OUT/$archive.sha256")" > "$OUT/$target.json"
done

case $(uname -m) in x86_64) NATIVE=x64 ;; aarch64|arm64) NATIVE=arm64 ;; *) NATIVE= ;; esac
if [[ -z $NATIVE || " ${ARCHES[*]} " != *" --arch $NATIVE "* ]]; then
  echo "This box ($(uname -m)) cannot start any archive it built, so the release is unchecked; build with --arch ${NATIVE:-x64 on an x64 box} too." >&2
  exit 1
fi
name=cupola-$VERSION-linux-$NATIVE
scratch=$(mktemp -d /tmp/cupola-release-check-XXXXXX)
trap 'rm -rf "$scratch"' EXIT
tar -xzf "$OUT/$name.tar.gz" -C "$scratch"
echo "Starting $name's host on a throwaway folder"
node clients/t3/cupola/cli/pack/startCheck.ts --cupola "$scratch/$name/bin/cupola"
echo "Start check passed for $name; every other architecture's archive has the same JavaScript."
