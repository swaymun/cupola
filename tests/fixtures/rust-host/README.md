# The Rust host, for the upgrade's tests

Cupola's host was a Rust program (`wonderd`) until the TypeScript host replaced it. The upgrade from
it is tested against what it left behind, in two forms. Nothing here builds a Rust host.

## A recorded data folder (`data/`, `devices.json`, `fixture.ts`)

`data/` is the data folder of a throwaway Rust host, exactly as it was on disk after a phone
("Fixture iPhone") and Chrome paired with it and each opened a sealed session: `wonder.sqlite3`
(one consistent file from `VACUUM INTO`, every store migration through 0157 applied), the host key,
the host installation id and `headless/`. `devices.json` holds what the two devices kept: their
P-256 keys, session and CSRF tokens, the host key pin and the device list the owner saw. These are
keys of a throwaway host that never left loopback; they open nothing else.

`rustHostFixture(to)` (bun) copies the folder to `to` and returns the devices as the oracle's
pairing driver holds them (`tests/oracle/tools/device.ts` `Paired`). A Rust session lasts an hour,
so the copy's `sessions.expires_at_ms` is moved forward by the time since the recording: the copy
is what the Rust host would leave if it stopped now.

Recorded on 2026-11-18 from `wonderd` built with `--features experimental-headless` at main
`664cd4636`, the last commit that has `crates/wonderd`, by the oracle's driver: `startHost`, `pair`
twice, a sealed session each (`auth.challenge`, sign-in, `host.name`), `GET /api/v1/devices`, then
the snapshot. It cannot be recorded again without that source.

| User | Reads |
| --- | --- |
| `clients/t3/cupola/server/test/upgrade-start.e2e.ts` | the phone: upgrade on first start, progress events, crash and resume |
| `clients/t3/cupola/migrate/test/runner-repair.e2e.ts` | the phone: the same key and session open on the TypeScript host, renewal |
| `distribution/macos/app/accept-upgrade.ts` | the phone and Chrome: the Mac app upgrades the folder in place |

## The old store's schema (`store-migrations/`)

The Rust store's SQL migrations, 0001 to 0157, unchanged. `@cupola/migrate`'s tests build old stores
from them (`clients/t3/cupola/migrate/test/runnerFixture.ts`, `test/support/oldStoreFixture.ts`).

## The last published release (`release.json`, `fetch-release`)

A test that needs a Rust host *running* (the new release installed over it) uses the last public
Rust release, 1.0.259. `fetch-release <platform>` downloads the published archive, checks it against
the SHA-256 in `release.json` (the release's own `stable.json` values) and prints its path;
`--unpack` prints an unpacked folder (`cupola`, `wonderd`, `uninstall.sh` at its top on Linux).

| User | Platform |
| --- | --- |
| `clients/t3/cupola/cli/pack/acceptance/clean-box.sh` (`upgrade`) | `linux-x86_64` |
| `distribution/macos/app/accept-over-running-rust.sh` | `macos-aarch64` |
| `scripts/windows/package-check` (the upgrade proof) | `windows-x86_64` |

## The Rust release's installer (`install.sh`)

The root `install.sh` as it was while 1.0.x was current (main `ffc00d8`): it installs the Rust host's
`cupola` and `wonderd` from a feed. The root installer now fetches 2.x releases and runs their own
installer, so it cannot set up a Rust host; `clean-box.sh --only upgrade` serves this copy to install
1.0.x before upgrading over it. Keep it unchanged: it is what 1.0.x users ran.
