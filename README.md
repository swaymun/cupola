<p align="center">
  <img src="apps/ios/Wonder/Assets.xcassets/AppIcon.appiconset/AppIcon.png" width="88" alt="Cupola sun icon">
</p>

<h1 align="center">Cupola</h1>
<p align="center"><strong>Your Mac’s agents, on your iPhone and iPad.</strong></p>

Cupola is a messenger for the coding agents on your Mac: Codex, Claude Code,
OpenCode, Cursor and threads started in T3 Code. Your Projects and their threads
show up on your phone. Reply, answer an agent’s questions, approve what it asks to
do, review code changes and files, and view your Mac’s screen. The agents keep
running on your Mac; conversations and files stay there, with local copies on your
paired devices. There is no account, subscription or model credits: your agents use
your own sign-ins and plans.

<p align="center">
  <img src="assets/screenshots/chats.png" width="260" alt="Cupola on iPhone: pinned threads and a Project’s threads in the Chats list, with a conversation beside it (demo content)">
  <img src="assets/screenshots/approval.png" width="260" alt="Cupola on iPhone: a request to push a branch, with Allow once, Allow for this session, Decline and Stop this turn (demo content)">
</p>

This repository is the whole product: the host on your computer, Cupola for
Chrome, the iPhone and iPad app, the computer-sharing helpers and the optional
push service. It is MIT licensed; the host and Cupola for Chrome are built on
[T3 Code](https://github.com/pingdotgg/t3code) (MIT), see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Install

**Mac** (Apple silicon, macOS 14 or later):

```sh
brew install --cask swaymun/tap/cupola
cupola setup --autostart     # sets up, starts now and at every login
cupola status --check
```

**iPhone or iPad** (iOS 26 or later): join the [TestFlight beta](https://testflight.apple.com/join/2WSyUHZY).

**Pair:** with the phone on the Mac’s Wi-Fi, run `cupola pair`, tap **Add computer**
in the app and scan the code, then type the verification text the phone shows into
the Mac’s Terminal. Joining the same network alone never gives a phone access.

More detail, including Tailscale for away from home, agent sign-in, Linux and
Windows hosts and troubleshooting, is in [INSTALL.md](INSTALL.md). An AI agent
setting Cupola up for someone should follow [SETUP.md](SETUP.md).

## Build from source

Full instructions and the checks are in [DEVELOPMENT.md](DEVELOPMENT.md). In short:

**Host** (TypeScript, `clients/t3`: T3 Code's server, unchanged in `clients/t3/upstream/`,
with Cupola's modules in `clients/t3/cupola/`). Node and pnpm are pinned and fetched with
their checksums checked:

```sh
source clients/t3/scripts/toolchain.sh && t3_use_toolchain clients/t3/toolchain.json
(cd clients/t3 && pnpm install --frozen-lockfile)
node clients/t3/cupola/server/src/main.ts --base-dir /tmp/cupola-home
bash clients/t3/check.sh
```

**Cupola for Chrome** (`clients/chrome`, needs [Bun](https://bun.sh)):

```sh
bash clients/chrome/check.sh --browser   # install, typecheck, tests, build, browser tests
```

**iOS app** (`apps/ios`, Xcode, iOS 26 SDK). The signing team is left empty, so a
simulator build needs no Apple ID:

```sh
xcodebuild -project apps/ios/Wonder.xcodeproj -scheme Diagnostics \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

To run on a device, choose your own team and bundle identifiers in Xcode; see
[apps/ios/README.md](apps/ios/README.md).

## How it works

The host runs on your computer: T3 Code's server, started by Cupola's entry point
with T3's hosted relay, cloud, sign-in and telemetry off, plus Cupola's modules for
pairing, devices, the sealed channel, notifications and computer sharing. It drives
your installed agents through T3's providers and keeps Projects and chats in a local
SQLite store. Cupola for Chrome (`clients/chrome`) is T3 Code's web app inside a
Chrome extension, talking to the host on `127.0.0.1` over one sealed connection. The
native SwiftUI app (`apps/ios`, with shared Swift code in `apps/native`) talks to the
host directly over your Wi-Fi or Tailscale. Pairing needs you at the computer: each
device's key is approved there and every session is sealed with it. Screen sharing
uses a Swift helper on macOS (`native/computer-use`) and a Rust helper on Linux and
Windows (`crates/wonderd/computer-helper`). An optional Cloudflare Worker
(`services/push`) carries notification previews that only your computer and phone
can decrypt.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md): how to propose and test a change.
- [SECURITY.md](SECURITY.md): how to report a vulnerability, and the trust model.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [LICENSE](LICENSE).
