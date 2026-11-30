# Cupola.app with the TypeScript host

`scripts/package-t3-mac.sh` builds the Mac app that replaces the Rust Cupola.app: T3 Code's server, Cupola's
modules and CLI, Node 24 and the native add-ons, and the existing Swift computer helper, in one windowless
app with the same bundle identity (`com.saimun.wonder`). It never installs, notarizes, uploads or publishes.

    WONDER_BUILD_VERSION=2.0.0 scripts/package-t3-mac.sh .local/release/t3-mac/Cupola.app
    WONDER_CLI_STAGING=1 …   acceptance identity com.saimun.wonder.cli-staging (LaunchAgent …cli-staging.cli)
    WONDER_UNSIGNED=1 …      skip signing

## Layout

| Path in the app | What | Made by |
| --- | --- | --- |
| `Contents/MacOS/cupola` | The launcher: runs the bundled Node on `host/cli.mjs` as its child, so every host process descends from the app and macOS attributes grants to Cupola | `Launcher.swift`, `swiftc -O` |
| `Contents/Resources/node/` | Node 24.21.0 (`bin`, `lib` with npm and npx for ACP agent installs; no corepack), SHA-256 from `scripts/node-pin.py` | the script |
| `Contents/Resources/host/*.mjs` | `cli.mjs`, `server.mjs` (Cupola's entry with T3's server), `upgrade.mjs`, T3's `bin.mjs` and `claude-history-worker.mjs`, shared chunks; one flat folder | `bundle.mjs` (rolldown from the clients/t3 install) |
| `Contents/Resources/host/node_modules/` | What the bundle leaves external, as T3's own CLI build does: node-pty, bufferutil, utf-8-validate, ffi-rs/koffi, @ff-labs, transcribe-cpp, playwright-core, @cursor/sdk, undici, zod | `stage-externals.mjs`, copied from the frozen install (no download) |
| `Contents/Resources/host/skills/`, `rig/` | Files Cupola's settings and simulators modules read at run time | `bundle.mjs` `ASSETS` |
| `Contents/Helpers/WonderComputerUse`, `…Discovery` | The existing Swift computer helper; the host runs it through `cupola-computer-helper` (`WONDER_COMPUTER_USE_BIN`) |
| `Contents/Helpers/cupola-computer-helper` | A link to the launcher: starts `WonderComputerUse` as its child, because the helper accepts only `Contents/MacOS/cupola` as its parent, and only when the app's own bundled Node (same signing team) started that launcher | the script | `swift build` in `native/computer-use` |
| `Contents/Helpers/cupola-ask-allow` | A link to the launcher: the "Allow Chrome to connect?" alert (`WONDER_LOCAL_APPROVAL_BIN`) | the script |
| `Contents/Frameworks/WebRTC.framework` | The helper's WebRTC | as before |

`bundle.mjs` sends a package whose default entry cannot be bundled to the entry that can (jsonc-parser's UMD
`main` to its ES build) and fails on a chunk that would still require a file that is not shipped; the list and
the check are `clients/t3/cupola/cli/pack/bundleChecks.ts`, shared with the Linux release.

`bundle.mjs` defines the release's version (`__CUPOLA_RELEASE_VERSION__`, the same `WONDER_BUILD_VERSION` as
`Info.plist`): the one version the host, `cupola --version`, `cupola status` and the update check use.
`verify.sh` fails an app whose host says another version than its `Info.plist`.

`sign.py` signs every Mach-O inside out with the one Developer ID Application identity (on the Mac mini, in
`~/Library/Keychains/wonder-signing.keychain-db`, unlocked from `~/.config/wonder/signing.env` as
`scripts/setup-remote-developer-id.sh` set it up); Node and the add-ons keep their vendor entitlements. With no
identity the build is left unsigned and the script says so. `verify.sh` checks the layout, that every add-on
loads in the bundled Node (node-pty runs a program), the CLI answers, and every Mach-O carries the team id.

## How it runs

- **Login service.** `cupola setup --autostart` writes the Rust app's LaunchAgent, unchanged in what it runs:
  label `<bundle id>.cli`, `/usr/bin/open -g -n -a Cupola.app --args __macos-serve <data>/headless/launch-environment.json`.
  LaunchServices starts the app, the launcher applies the launch environment and writes to the host log,
  and the CLI runs the upgrade step and then `start --foreground`. A Rust Cupola's existing LaunchAgent
  therefore starts the new app after the app is replaced. `cupola start` goes the same way.
- **Opened from Finder.** The first run sets up with the defaults if needed, stops a Rust host still running
  from before the update, and installs the login service (which starts the host). A failure shows an alert.
- **`cupola://start`.** Cupola for Chrome's **Start Cupola** (shown when nothing answers on the paired port)
  opens this URL; `Info.plist` declares the `cupola` scheme (`CFBundleURLTypes`). The launcher, opened by
  LaunchServices with the URL as an Apple event, starts the host the way login does: with the login service
  installed it runs that LaunchAgent now (`launchctl kickstart`, or `bootstrap` when booted out), so the host
  gets its own launch environment and data folder; without one, `cupola start`. Nothing shows and nothing comes
  to the front. With the host already running, the URL still opens a new copy (the serving launcher answers no
  Apple events), and the host it would start sees the running one and exits; the running host is untouched.
- **Upgrade.** Before every start, `upgrade.mjs` moves an installed Rust Cupola's store
  (`<data>/wonder.sqlite3`) into T3's database once (`clients/t3/cupola/migrate`); it reads the old database
  only, and a finished upgrade is a no-op. The data folder stays `~/.cupola`.
- **Allow Chrome to connect.** The extension's "Connect this browser" calls `POST /api/v1/pairing/local`
  on loopback; the host runs `cupola-ask-allow Chrome`, and Allow confirms the pairing (Don't Allow, or no
  answer before the claim's challenge expires, refuses it).
- The T3 socket (the extension speaks T3 inside the sealed channel) is on by default; `CUPOLA_T3_SOCKET=0` turns it off.

## Updates: what an installed Cupola takes

`feed-fragment.sh APP OUT [--release]` writes the release archive (`Cupola-<version>.zip`) and its feed
fragment (`macos-aarch64.json`) for `scripts/prepare-cli-feed.py`, and checks the app against what an installed
Cupola requires of an update; `--release` fails when a check is missing. Both updaters read the same feed
(`stable.json`, `versions/<v>.json`; `clients/t3/cupola/modules/host-update/README.md`).

| The installed Cupola requires | 1.0.x (Rust, `macos.rs` `update`) | 2.x (`cli/src/update.ts`) |
| --- | --- | --- |
| The feed's `macos-aarch64` artifact with a 64-hex SHA-256 the download matches | yes | yes |
| A zip that unpacks to `Cupola.app` | with `tar -xf`: the zip is made with `ditto --norsrc`, or `._` files break the framework's signature | with `ditto -x -k` |
| Its own bundle identifier, `CFBundleExecutable` cupola, `LSUIElement`, `CFBundleVersion` the feed's version | yes | identifier and version |
| `codesign --verify --deep --strict`, team 8KKNVD7758, Developer ID | yes | yes (as a requirement) |
| Gatekeeper accepts it (`spctl --assess --type execute`): **notarized** | yes | yes |
| A **stapled** ticket (`xcrun stapler validate`) | yes | no |
| `Contents/MacOS/cupola --version --json` says the feed's version | yes | yes |
| The same designated requirement for the app and `Contents/Helpers/WonderComputerUse`, or the privacy grants are reset (`tccutil reset`) | yes | no reset |
| After the swap, `cupola start --json` exits 0 | yes | yes |
| Within 60 s: `<data>/headless/supervisor.lock` is held (`flock`), `supervisor.pid` names a process whose program is the new `Contents/MacOS/cupola`, and `host.status` answers the loopback capability on `/api/v1/rpc` | yes: otherwise it puts 1.0.x back | the supervisor's command line names the app and `cupola status --json` answers |

So a 2.x app is a valid update for a Mac on 1.0.259 when it is notarized and stapled, and because:

- the launcher holds the Rust host's lock while it serves (`Launcher.swift` `holdHostLock`), and the host
  records the launcher's pid as its supervisor (`cli/src/macApp.ts` `supervisorPid`); without these 1.0.259
  reads the new host as not running and undoes the update after a minute (measured on main's build);
- the identity, the signing requirements of the app and the helper, and the data folder are unchanged, so
  the grants, the login service and the pairings stay, and the first start moves the old store (`upgrade.mjs`).

**Linux and Windows cannot update from 1.0.x with its own `cupola update`.** The Rust updater takes only an
archive holding the Rust host's programs (`cupola` and `wonderd`; `cupola.exe`, `wonderd.exe` and
`uninstall.ps1` on Windows) and accepts a restarted host only when its supervisor is that `cupola`, which a
release that runs on Node cannot be. It says "The release has no `cupola`; nothing changed." and keeps
running. The one command there is the installer, which replaces the Rust release in place and keeps its data:

    curl -fsSL https://github.com/swaymun/cupola/releases/latest/download/install.sh | sh     # Linux
    install.ps1 from the release                                                                # Windows

(`clients/t3/cupola/cli/pack/acceptance/clean-box.sh --only upgrade` runs both steps on Linux: the refusal,
then the installer over the running Rust host with a paired device.)

## Checks (Mac mini, throwaway homes and data folders; never ~/.cupola or an installed Cupola)

| Command | What it proves |
| --- | --- |
| `distribution/macos/app/verify.sh APP` | Layout, add-ons load, signatures (starts no host) |
| `node clients/t3/cupola/cli/pack/startCheck.ts --cupola APP/Contents/MacOS/cupola` | The app's host starts on a throwaway data folder and loopback port, is ready, and stops. The last step of `scripts/package-t3-mac.sh`: a host that does not start fails the build with its own error (clients/t3/cupola/cli/PACKAGING.md, "Start check"). `--data FOLDER` starts on a copy of an older release's data folder |
| `distribution/macos/app/accept-install.sh APP` | Install a copy, open it as Finder does, LaunchAgent starts the host, stop/start, uninstall (staging build) |
| `bun distribution/macos/app/accept-upgrade.ts APP` | A Rust host's recorded data folder (`tests/fixtures/rust-host`) with a phone and Chrome paired, upgraded by the app's start; both open sealed sessions with no re-pairing |
| `bun distribution/macos/app/accept-allow.ts APP` | The extension connects through Connect this browser and the Allow alert; Don't Allow refuses (needs `cd clients/chrome && bun run build`) |
| `distribution/macos/app/measure-start.sh APP 3` | Start time and memory |
| `distribution/macos/app/accept-quarantined.sh FEED_DIR` | A release's Mac archive as a new Mac gets it: downloaded with curl from a loopback server, quarantined, accepted by Gatekeeper as notarized with a stapled ticket, and its host started on a throwaway folder. No Finder, no LaunchServices |
| `distribution/macos/app/accept-update-from-rust.sh APP [--unnotarized]` | The published 1.0.259, in a throwaway prefix with a device paired, updates to APP with its own `cupola update` from a loopback feed; the 2.x host keeps the installation id, the device's session opens, the store is moved. Production identity (1.0.259 takes no other). A build that is not notarized needs `--unnotarized`: 1.0.259 must refuse it at Gatekeeper's check, and the script then does 1.0.259's remaining steps itself, accepted by the 1.0.259 program reading the new host (needs bun) |
| `distribution/macos/app/accept-update.sh OLD NEW [--unnotarized]` | An installed 2.x app updates to a newer one with `cupola update` from a loopback feed, offers nothing afterwards, and `cupola update --rollback` goes back. With `--unnotarized` the installed command must refuse at Gatekeeper's check; the same update then runs from source without that check (`cli/pack/acceptance/macUpdate.ts`). `--stopped` updates a stopped host (`cupola stop`, `cupola update --yes`, then a foreground start), so nothing goes through LaunchServices; `--feed DIR` serves an assembled feed (`scripts/assemble-release.sh`) instead of making one |

Each of these starts hosts on its own loopback port with a throwaway data folder. A host that LaunchServices
starts (`cupola start`, an update's restart) gets the signed-in person's own HOME, whatever the shell's is:
the launch environment carries the data folder and PATH, not HOME. Such a host registers itself with Chrome in
that real home (`~/Library/Application Support/Cupola/Chrome`, `NativeMessagingHosts/com.saimun.cupola.json`),
naming the throwaway app. So on an account where Cupola is set up, `accept-update-from-rust.sh` and
`accept-update.sh` refuse to run and say so; `accept-update.sh --stopped` is the path that is safe there.

An agent's session can neither click a window nor capture the screen, so `accept-allow.ts` runs a launcher
built from the same `Launcher.swift` with `-D CUPOLA_RENDER_ALERT`, which draws the alert's own window into a
PNG and answers it. Release builds do not contain that code.
