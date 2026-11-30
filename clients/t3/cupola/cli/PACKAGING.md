# Cupola's Linux release

One archive per architecture holds everything Cupola's host needs on Linux. Nothing on the computer is
required beyond glibc 2.35 (Ubuntu 22.04, Debian 12) and its usual runtime (`libstdc++`, `libgcc_s`): no
Node, no npm, no compiler, no Python. Nothing is published by any of this.

## Build

    scripts/release-t3-linux.sh 1.2.3                  # x64 and arm64
    scripts/release-t3-linux.sh 1.2.3 --arch x64

It runs on any Debian or Ubuntu box (x64 builds arm64 too: no native code is compiled) with curl, xz, readelf,
git, patchelf and dpkg-deb, from a clean committed checkout (`CUPOLA_RELEASE_ALLOW_DIRTY=1` for a test build,
recorded in `release.json`). Output in `.local/release/t3-linux-<version>/`:

| File | What |
| --- | --- |
| `cupola-<v>-linux-<arch>.tar.gz` and `.sha256` | the release |
| `cupola-<v>-linux-<arch>.elf.json` | every ELF file: architecture, glibc versions and libraries it needs |
| `work/` | the unpacked tree, the staged packages and the verified downloads (reused by the next build) |

The build ends by starting what it built (see "Start check"); a release whose host does not start fails.

## What is in it

    bin/cupola          the command: runs node/bin/node lib/cli.mjs
    node/bin/node       Node at T3's pin (clients/t3/toolchain.json), its RUNPATH set to node/lib
    node/lib/           libatomic.so.1 from Ubuntu 22.04 (pack/native-libraries.json)
    lib/*.mjs           `vp pack` of our CLI, our server and T3's server (vite.config.ts `pack`)
    lib/share/          files our modules read at run time from the repository (pack/repoFiles.ts)
    lib/node_modules/   the packages T3 keeps on disk: native addons, Playwright, Cursor's SDK
    install.sh, uninstall.sh, release.json, SHA256SUMS, LICENSE, THIRD_PARTY_NOTICES.md, licenses/

How each part is made and checked (pack/build.ts):

- **JavaScript.** Bundled the way T3 bundles its own server, with T3's own rule for what stays a package
  (`upstream/scripts/lib/cli-external-packages.ts`). T3's entries keep their names (`bin.mjs`,
  `claude-history-worker.mjs`) because T3 runs them from beside its chunks. T3's build-time relay, sign-in
  and telemetry constants stay undefined, as when it runs from source.
- **Packages the bundle cannot take whole (pack/bundleChecks.ts).** A package whose default entry is a UMD or
  CommonJS file that loads its own files at run time goes to its ES build (`BUNDLE_ALIASES`: jsonc-parser, as
  T3's own `alias` does). The build fails on any chunk that still calls `require("./…")` for a file that is not
  beside it, naming the package it came from.
- **Packages on disk.** T3's set plus fff's glibc binary, installed with pnpm for the target architecture,
  every version pinned to `clients/t3/pnpm-lock.yaml`. The build fails if any installed package is not in the
  lockfile with the same integrity. No package install script runs; every native addon here ships prebuilt.
- **Node.** Downloaded from nodejs.org and checked against `toolchain.json`. Node 26 needs `libatomic.so.1`,
  which minimal Ubuntu and Debian images lack, so the release ships Ubuntu 22.04's own copy (the `.deb` pinned
  by SHA-256 as apt verified it) and points this Node at it with its RUNPATH; nothing else on the computer
  sees it. `release.json` records both the published archive's hash and the patched binary's.
- **Native-code gate (pack/elf.ts).** Every ELF file must be for the target architecture, need glibc 2.35 or
  older, and need only libraries a minimal system has, the release ships, or `OPTIONAL_LIBRARIES` explains
  (Vulkan for T3's speech engine's GPU backend; koffi's musl build).
- **Integrity.** `SHA256SUMS` lists every file; `install.sh` checks all of them before it runs any.

## Start check

    node clients/t3/cupola/cli/pack/startCheck.ts --cupola <the package's cupola command> [--data FOLDER] [--keep]

The last step of every package build: `scripts/release-t3-linux.sh` (this box's architecture's archive,
unpacked), `scripts/package-t3-mac.sh` (`Cupola.app/Contents/MacOS/cupola`) and
`scripts/release-t3-windows.ps1` (`bin\cupola.cmd` on Windows; on a Linux box the packager's Linux
verification stage, whose `app/*.mjs` must be the package's byte for byte). It exists because Cupola.app
2.0.4 passed every static check and stopped on every start: T3 v0.1.10 brought in jsonc-parser, whose UMD
entry the bundle wrapped with a `require("./impl/format")` that no shipped file answers.

It makes a throwaway home and data folder under `/tmp` and picks a free loopback port; runs `cupola setup
--tunnel none --listen 127.0.0.1:<port>` and `cupola setup --lan off` (no Tailscale, no same Wi-Fi port, no login
service); runs `cupola start --foreground`; waits until T3's server prints its ready line, its readiness
route answers and `/healthz` answers; runs `cupola stop` and expects exit 0; deletes the folder. It fails at
once, printing the host's last 60 lines, when the host exits or the supervisor records that the server
stopped (`host_exited` in `logs/wonderd.jsonl`), and after 120 s otherwise.

`--data FOLDER` starts on a copy of an existing data folder instead (the original is only read): the
upgrade from an older release's data. `--keep` leaves the throwaway folder and prints where it is.

What it does not prove: code that loads only when used (a provider's first session, a tool) and anything
that needs a second device. The clean-box acceptance below covers pairing.

## Install, upgrade and uninstall

    tar -xzf cupola-1.2.3-linux-x64.tar.gz && cupola-1.2.3-linux-x64/install.sh

`install.sh` (no administrator rights) checks the files, the architecture and glibc, then runs
`lib/install.mjs` (src/install.ts) with the release's own Node:

- installs into `~/.local/share/cupola/versions/<v>` and links `~/.local/bin/cupola` to it, with the Rust
  release's receipt (`install.json`, owner `wonder-cli-v1`), so either uninstaller reads it;
- on a computer never set up, runs `cupola setup` (`--name`, `--tunnel`, `--origin` pass through), then
  `cupola setup --autostart`: the systemd user unit `wonder.service` runs the release's Node directly;
- **replaces an earlier install in place**, the Rust host's included: it stops the running host first
  (service or `cupola start`), moves the link, removes the Rust release's `wonderd` link, keeps the old
  version's folder (recorded as `previous`) and points the same `wonder.service` at the new release.
  Going back: `<previous> service install`, then relink `~/.local/bin/cupola`.
- `--no-service` skips creating a service; one that exists is still moved to the new release.

`~/.local/share/cupola/uninstall.sh` (the repository's `uninstall.sh`, unchanged) removes the install and
keeps `~/.cupola`. Run `cupola stop --uninstall` first.

## Update

    cupola update --check            whether the feed has a newer release; changes nothing
    cupola update [--yes]            install it and restart the host on it
    cupola update --channel nightly  follow nightly from now on (remembered in install.json)
    cupola update --version 0.9.1    exactly that release (`versions/0.9.1.json`), older ones too
    cupola update --rollback         go back to the release that ran before

The feed and its checks are the Rust host's (modules/host-update/README.md, "Cupola's own updates").
`cupola update` (src/update.ts) runs only from an installed release: the receipt's `versions/` folder holds
the running CLI, or the CLI is inside Cupola.app.

- **Linux (and Windows, untested).** The archive is unpacked and checked (SHA-256, `SHA256SUMS`,
  `release.json`, `bin/cupola --version --json`) in `versions/.update-<pid>`, then moved to `versions/<v>`. A
  running host is asked (`update.work`, `update.prepare`; agents at work need `--yes`, computer sharing
  defers), stopped, and `~/.local/bin/cupola` moves to the new release (`cupola.cmd` on Windows); the
  receipt names it and the one before (`previous`). The new release's own `cupola setup --autostart` (or
  `cupola start`, as the host ran before) starts it.
- **macOS.** The zip is unpacked beside the app with `ditto`, checked (`codesign -R`, `spctl`, `Info.plist`,
  `Contents/MacOS/cupola --version --json`), the host stopped, the app moved to `~/.cupola/headless/previous/`
  and the new one put in its place, then started with its own `cupola start`. `spctl` passes only a notarized
  app. What a Mac on Cupola 1.0.x requires of the same archive, and the acceptance for both
  (`accept-update-from-rust.sh`, `accept-update.sh`): distribution/macos/app/README.md, "Updates".
- **From Cupola 1.0.x (the Rust host).** On a Mac its own `cupola update` installs a 2.x app. On Linux and
  Windows it refuses a 2.x archive and changes nothing (it takes only the Rust host's programs); the way is
  the installer above, which replaces the Rust release in place.
- **Restart check.** Within 60 s the host's supervisor must run the new release (its command line) and
  `cupola status --json` must show it answering `host.status`. Otherwise the previous release is put back
  (link, receipt, or app) and started the same way, the new one is removed, and the update fails saying so.
- **Kept.** The release before stays for `--rollback`; older release folders are removed.

## Acceptance

    clients/t3/cupola/cli/pack/acceptance/clean-box.sh --tarball <x64 or arm64 archive> --out <dir>

Throwaway containers with systemd as init and nothing of Cupola (pack/acceptance/Dockerfile):

- **fresh**, Ubuntu 22.04: install, the service starts, the oracle's pairing driver (pack/acceptance/driver.ts
  on tests/oracle/tools) pairs a device over the home network and opens its sealed session; three cold starts
  (page cache dropped) to `/healthz` and to T3's server being ready; idle memory after 30 s; a clean stop; the
  uninstaller. An arm64 archive runs the same checks under QEMU, without the timings.
- **upgrade**, Ubuntu 24.04: the Rust release installed by its own installer (`tests/fixtures/rust-host/install.sh`) from a loopback feed,
  initialized and run as `wonder.service`; its own `cupola update`, offered the new archive, must refuse it and
  keep running; a device paired; then the new `install.sh`. The device's session must open on the new host, and
  `cupola_upgrade` must record the migration.

The Rust release is the last one published, 1.0.259, downloaded and checked against its SHA-256 by
`tests/fixtures/rust-host/fetch-release linux-x86_64 --unpack` (`--rust <dir>` names another folder with the
Rust host's `cupola` and `wonderd`).
It needs docker, bun, sudo (for `nsenter` and dropping the page cache) and, for arm64, `qemu-user-static`.

## Start and memory

What a release does so the host starts sooner and holds less while it idles. Each was measured on the
packaged host before it went in (PERF-HOST-MEM, 2026-11-20); the tools to measure again are in
`modules/t3-socket/test/` (`bench.ts --release DIR`, `profile.ts --release DIR`, `loadCost.ts`).

- **Memory goes back when the host idles (server/src/idleMemory.ts).** V8 grows its heap while the server
  loads and works (the young generation alone to 64 MB) and returns none of it by itself. Once the main
  thread has been quiet for two seconds after a start, the server runs one memory-reducing collection (a
  pause of about 0.1 s), and again after later work grew the heap by 16 MB and the host has been quiet for
  ten seconds, at most once a minute. A young generation capped from the start was measured too and not
  taken: it made every request collect more often (creating a chat took 10% to 24% longer).
- **Launch settings (server/src/launch.ts).** The supervisor starts the server with `--expose-gc` (what the
  collection above needs) and, on Linux, glibc's allocator held to two arenas and a fixed trim threshold.
  The server removes the allocator settings from its own environment before it starts anything, so agents,
  terminals and tools run with the owner's.
- **Chunks in ASCII, without documentation comments (pack/asciiChunks.ts, vite.config.ts).** V8 keeps every
  loaded chunk's source for as long as the process runs, at two bytes a character once a file holds one
  character above U+00FF. The build writes those characters as `\uXXXX` escapes, checks each chunk still
  parses to the same program, and fails on a chunk left outside ASCII (`NON_ASCII_CHUNKS` in pack/build.ts).
- **Compiled-code cache (server/src/compileCache.ts).** The first start of a release in a data folder
  compiles its 18 MB of JavaScript and keeps the result in `<data>/t3/caches/cupola-compile-cache/` (11 MB);
  every later start reads it. Node checks each entry against the chunk's content, and the folders of other
  releases are removed at start.

Where the rest goes, and why the entry cannot cut it: T3's server loads and builds every provider at start
(`loadCost.ts`: the providers' protocols and SDKs are about 40% of the heap its modules leave and a third
of the load time), and its services take about 0.4 s to come up after that. It also starts four database
reader threads, each a worker with its own V8 heap, 8 MB resident; two measured the same request times
and 15 MB less, which takes a patch to T3 and is not in a release yet.

## Measured

0.9.0 at 87291c6, 2026-11-17, x64, Ubuntu 22.04 container on a Boat box (8 vCPU), median of three:

| What | Value |
| --- | --- |
| Archive | 96.8 MiB (arm64: 89.9 MiB) |
| Unpacked | 309 MiB: Node 143 MiB, `lib/node_modules` 145 MiB (T3's speech engine 64 MiB, Cursor's SDK 36 MiB, fff 11 MiB), our and T3's JavaScript 20 MiB |
| Cold start (page cache dropped) to `/healthz` | 2.3 s (runs 3.8, 2.3, 2.0 s) |
| Cold start to T3's server ready | 3.2 s |
| Idle memory after 30 s, supervisor and server | 400 MiB PSS, 463 MiB RSS (cgroup 442 MiB) |

A source run of the server (Node stripping types on every start) takes about 5 s to ready on the same box.

The server alone, before and after the "Start and memory" changes (PERF-HOST-MEM, 405137e against de7be46,
2026-11-20, x64, a Boat box with 8 vCPU, no container, files in the page cache; medians, starts alternated):

| What | Before | After |
| --- | --- | --- |
| First start of a release in a data folder, to ready (11 starts each) | 1.20 s | 1.28 s (it writes the compiled-code cache) |
| Every later start, to ready (11 each) | 1.09 s | 0.91 s |
| Idle memory, empty host, 6 s after a first start (11 each) | 360 MB | 259 MB |
| Idle memory, empty host, a minute after a restart (2 series each) | 356, 361 MB | 239, 239 MB |
| Idle memory, 320 chats, 6 s after a restart and a first chat list (10 each) | 392 to 395 MB | 301 to 302 MB |
| Idle memory, 320 chats, 90 s after a restart (3 series each) | 319, 385, 388 MB | 256, 257, 260 MB |
| Supervisor and server after a fresh install, 20 s idle (2 each) | 466, 468 MB | 348, 349 MB |

With 320 chats the second collection comes no sooner than a minute after the first: at 60 s the host held
302, 303 and 263 MB (before: 378, 385, 388 MB). The baseline gives memory back by itself in some runs and
not in others (319 MB in one series of three).

## Known limits

- The upgrade's migration (`@cupola/migrate`) runs only once the server composes it (cupola/migrate/runner.md,
  "Where it runs"); until then the upgrade check's last two steps fail by design.
- The Linux computer-view helper (`crates/wonderd/computer-helper`) is not in this archive yet.
- ffi-rs ships and is loaded: fff, T3's workspace file search, loads it on the server's main thread at start.
  The known exit crash (a worker thread that loaded it) does not occur there; the acceptance checks the server
  stops with its normal interrupt status.
