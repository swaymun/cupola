#!/usr/bin/env bash
# Builds the release wonder-computer-helper for Linux inside the glibc 2.35 baseline.
# Run on a Linux build VM with Docker. Local output only; no host Cargo cache crosses the ABI boundary.
#
#   LK_CUSTOM_WEBRTC=/path/to/source-built-sdk crates/wonderd/computer-helper/build-linux.sh
#
# Writes .local/build/computer-helper-release-jammy/release/wonder-computer-helper. Run
# release-manifest.py on that file next: a manifest from a newer-libc build fails the hash check.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $(uname -s) == Linux ]] || { echo 'Build on Linux' >&2; exit 2; }
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
if (( CARGO_BUILD_JOBS > 4 )); then export CARGO_BUILD_JOBS=4; fi
# A prebuilt with statically linked H.264/FFmpeg is development-only.
# The container re-entry builds the helper with the sealed SDK. Building it
# on the VM first can introduce newer glibc imports even from weak symbols.
: "${LK_CUSTOM_WEBRTC:?Set LK_CUSTOM_WEBRTC to the source-built WebRTC SDK}"
HELPER_TARGET="$PWD/.local/build/computer-helper-release-jammy"
mkdir -p "$HELPER_TARGET"
if [[ ${WONDER_LINUX_RELEASE_CONTAINER:-} != 1 ]]; then
  LK_CUSTOM_WEBRTC=$(python3 crates/wonderd/computer-helper/seal-webrtc.py --library "$LK_CUSTOM_WEBRTC")
  export LK_CUSTOM_WEBRTC
  command -v docker >/dev/null || { echo 'The release helper needs Docker for the Ubuntu 22.04 / glibc 2.35 build container (install docker.io).' >&2; exit 2; }
  # The SDK's hermetic libc++ needs Clang 21; it still links against this container's glibc 2.35.
  docker build --tag wonder-computer-helper-builder:jammy - > "$HELPER_TARGET/container-build.log" 2>&1 <<'DOCKER'
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
ENV PATH=/opt/cargo/bin:/usr/local/bin:$PATH
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
    build-essential binutils ca-certificates clang cmake curl git libclang-dev \
    libglib2.0-dev libssl-dev pkg-config python3 xz-utils gnupg \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://sh.rustup.rs -o /tmp/rustup.sh \
    && sh /tmp/rustup.sh -y --no-modify-path --profile minimal --default-toolchain stable \
    && chmod -R a+rX /opt/rustup /opt/cargo && rm /tmp/rustup.sh
RUN set -eu; \
    curl -fsSL https://apt.llvm.org/llvm-snapshot.gpg.key \
      | gpg --dearmor -o /usr/share/keyrings/llvm.gpg; \
    echo 'deb [signed-by=/usr/share/keyrings/llvm.gpg] https://apt.llvm.org/jammy/ llvm-toolchain-jammy-21 main' > /etc/apt/sources.list.d/llvm.list; \
    apt-get update -qq && apt-get install -y --no-install-recommends clang-21 \
      && rm -rf /var/lib/apt/lists/*
DOCKER
  docker image inspect wonder-computer-helper-builder:jammy --format '{{.Id}}' > "$HELPER_TARGET/container-image.txt"
  SDK_NAME=$(basename "$LK_CUSTOM_WEBRTC")
  # Separate registries/objects from native VM builds; never reuse a newer-libc object.
  exec docker run --rm --user "$(id -u):$(id -g)" --volume "$PWD:/src" --workdir /src \
    --volume "$LK_CUSTOM_WEBRTC:/wonder-webrtc/$SDK_NAME:ro" \
    --env "LK_CUSTOM_WEBRTC=/wonder-webrtc/$SDK_NAME" \
    --env HOME=/tmp --env RUSTUP_HOME=/opt/rustup \
    --env CARGO_HOME=/src/.local/build/computer-helper-release-jammy-cargo \
    --env CARGO_BUILD_JOBS --env WONDER_LINUX_RELEASE_CONTAINER=1 \
    wonder-computer-helper-builder:jammy bash crates/wonderd/computer-helper/build-linux.sh
fi
[[ $(getconf GNU_LIBC_VERSION) == 'glibc 2.35' ]] || { echo 'Release container must use glibc 2.35; rebuild the Jammy image.' >&2; exit 2; }
(
  cd crates/wonderd/computer-helper
  CXX=clang++-21 CARGO_TARGET_DIR="$HELPER_TARGET" cargo build --locked --release --bin wonder-computer-helper
)
{ getconf GNU_LIBC_VERSION; rustc -Vv; cc --version; } > "$HELPER_TARGET/toolchain.txt"
echo "$HELPER_TARGET/release/wonder-computer-helper"
