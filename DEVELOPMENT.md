# Build Cupola from source

For normal use, follow [the installation guide](INSTALL.md). Cupola has four parts:

| Part | Where | Language | Builds on |
| --- | --- | --- | --- |
| The host (the `cupola` command and server) | `clients/t3/` | TypeScript | Linux, macOS, Windows |
| Cupola for Chrome | `clients/chrome/` | TypeScript | Linux, macOS |
| The iPhone and iPad app | `apps/ios/`, `apps/native/` | Swift | macOS with Xcode |
| Computer sharing helpers | `native/computer-use/` (macOS), `crates/wonderd/computer-helper/` (Linux, Windows) | Swift, Rust | macOS; Linux |

A source build needs:

| Tool | For |
| --- | --- |
| bash, curl, git, Python 3 | Every script. The host's Node and pnpm are not installed by hand: `clients/t3/scripts/toolchain.sh` downloads the versions in `clients/t3/toolchain.json` and checks their SHA-256 first. |
| [Bun](https://bun.sh) | Cupola for Chrome's workspace and browser tests |
| Xcode (with command-line tools) on a Mac | The iOS app and the Swift packages. The app targets iOS 26. |
| Xcode's Metal Toolchain (`xcodebuild -downloadComponent MetalToolchain`, once per Xcode version) | SwiftTerm's Metal shader |
| Rust (stable, via [rustup](https://rustup.rs)) on Linux | The Linux and Windows computer helper only |

## The host (`clients/t3`)

The host is T3 Code's server (MIT, https://github.com/pingdotgg/t3code) with Cupola's
modules beside it. `clients/t3/upstream/` is T3 Code at the commit in
`clients/t3/upstream.json`, byte for byte; Cupola never edits it in place (the few
unavoidable changes are patches in `clients/t3/patches/`, explained in
`clients/t3/edits/`). Cupola's code is in `clients/t3/cupola/`. See
[clients/t3/README.md](clients/t3/README.md).

```sh
git clone https://github.com/swaymun/cupola.git
cd cupola
source clients/t3/scripts/toolchain.sh && t3_use_toolchain clients/t3/toolchain.json
(cd clients/t3 && pnpm install --frozen-lockfile)
node clients/t3/cupola/server/src/main.ts --base-dir /tmp/cupola-home
```

It prints `CUPOLA_SERVER_READY {json}` once it answers. It runs T3 with T3's hosted
relay, cloud, sign-in and telemetry off. Tests always use a throwaway home; the default
data directory is `~/.cupola/t3`.

Checks:

```sh
bash clients/t3/check.sh             # every step; --help lists them
bash clients/t3/check.sh --only install,typecheck,cupola
```

The steps include upstream integrity (every file under `clients/t3/upstream/` is T3's
blob or a recorded patch), T3's own test suites, Cupola's tests and the protocol replay
in `tests/oracle/`.

Packages (local output only; nothing is signed, uploaded or published):

```sh
scripts/release-t3-linux.sh 1.2.3 --arch x64        # .local/release/t3-linux-1.2.3/
node scripts/windows/t3-package.ts --version 1.2.3 --out .local/release/t3-windows-1.2.3
WONDER_BUILD_VERSION=1.2.3 WONDER_UNSIGNED=1 scripts/package-t3-mac.sh .local/release/t3-mac/Cupola.app   # on a Mac
```

How each package is laid out and checked: [clients/t3/cupola/cli/PACKAGING.md](clients/t3/cupola/cli/PACKAGING.md).

To move the host to a newer T3 Code release, `scripts/t3-pull <tag> --dry-run` measures
the pull and `scripts/t3-pull <tag>` does it; review and commit the result.

## Cupola for Chrome (`clients/chrome`)

A Manifest V3 extension whose pages are T3 Code's web app, built from
`clients/t3/upstream/apps/web` with Cupola's pages and replacement modules. It talks to
the host on `127.0.0.1` over one sealed connection. See
[clients/chrome/README.md](clients/chrome/README.md).

```sh
bash clients/chrome/check.sh             # install, typecheck, unit tests, brand check
bash clients/chrome/check.sh --browser   # the same, then build and the browser tests against a throwaway host
(cd clients/chrome && bun run build)     # dist/extension, to load unpacked from chrome://extensions
```

The browser tests start their own throwaway host on a free loopback port, with T3's
replay agent instead of a model.

## The iOS app

Open `apps/ios/Wonder.xcodeproj`. The **Wonder** scheme builds Release; the
**Diagnostics** scheme adds the fixtures and test driver ([DIAGNOSTICS.md](apps/ios/DIAGNOSTICS.md)).

The project ships with the signing team left empty. For a simulator build you need
no team and no Apple ID:

```sh
xcodebuild -project apps/ios/Wonder.xcodeproj -scheme Diagnostics \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

To run on a device, select your team on every target in Xcode (Signing &
Capabilities) and change the bundle identifiers (`WONDER_APP_BUNDLE_IDENTIFIER`,
`WONDER_WIDGET_APP_GROUP` and the extensions' identifiers in the build settings) to
ones you own: the checked-in identifiers belong to the released app. Push, Live
Activities and Sign in with Apple need your own Apple Developer setup and a push
Worker ([services/push/README.md](services/push/README.md)). Pairing, chats and
computer view do not.

The app links SwiftTerm through Swift Package Manager and the local package
`apps/native`.

## Computer sharing helpers

On macOS the host uses the Swift helper in `native/computer-use`
(`swift test --package-path native/computer-use`). On Linux and Windows it uses the Rust
helper in `crates/wonderd/computer-helper`; see its
[README](crates/wonderd/computer-helper/README.md). Its checks run on Linux:

```sh
python3 crates/wonderd/computer-helper/check.py
```

## Checks

```sh
bash clients/t3/check.sh
bash clients/chrome/check.sh --browser
swift test --package-path apps/native
swift test --package-path native/computer-use          # macOS
python3 crates/wonderd/computer-helper/check.py        # Linux
(cd services/push && npm ci && npm run check && npm test)
```

Repository conventions have their own checks, each printing one line per problem:
`scripts/check-theme`, `scripts/check-project-language`, `scripts/check-brand-name`,
`scripts/check-platform-wording`, `scripts/check-provider-branches`,
`scripts/check-privacy-manifests`, `scripts/check-test-timeouts`. `scripts/ci-changes
--plan BASE HEAD` prints which groups of checks a change needs.

The wire protocol is described in [docs/protocol/RPC.md](docs/protocol/RPC.md) and
[docs/protocol/RELAY.md](docs/protocol/RELAY.md). Native tests and their fixtures use
the product renderers; fixture success is not device or network qualification.

For simulator scenarios and screenshots see [apps/ios/TESTING.md](apps/ios/TESTING.md).
