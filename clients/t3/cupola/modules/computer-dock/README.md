# computer-dock

The phone's app launcher: the installed apps (a Mac's Applications folders), the host's Dock
(macOS reads the Dock's preferences; Linux and Windows ask the computer helper with `--dock`),
app icons, and opening an app in a view the phone controls. Ported from
`crates/wonderd/src/computer_apps.rs` and the launcher handlers of
`crates/wonderd/src/computer_sessions.rs` (`installed_apps`, `dock`, `installed_app_icon`,
`open_app`).

| File | What |
| --- | --- |
| `src/apps.ts` | `computer_apps.rs`: the scan, Info.plist and .icns reading, the Dock's preferences, `lsappinfo`, the helper's dock, launching |
| `src/png.ts` | the `image` crate operations used: read a PNG, resize it (triangle filter), write it |
| `src/host.ts` | `AppsHost`: the catalog (rescanned after 5 minutes), the Dock (cached 5 seconds), launching |
| `src/dock.ts` | the route handlers |
| `src/index.ts` | the route table |

Opening an app renews control with `computer-sessions`'s `Sessions.renewControl`, under the
session's control lock, as the Rust handler does. `pngjs` (7.0.0, the version upstream's own
lockfile pins) reads and writes the PNGs.

## Verify

    bash clients/t3/check.sh
    clients/t3/cupola/oracle-replay/oracle-replay --target ts --only computer-dock

`dock-and-open` replays at 100% with no accepted differences.

## Known Rust quirks (ported as they are)

- `GET /api/v1/computer/apps` answers `available: false` with "Opening apps from your phone works
  with a Mac." on Linux and Windows, although a helper's dock can open apps there.
- `GET /api/v1/computer/dock` reads the helper even when computer viewing is off (it needs only
  `WONDER_COMPUTER_USE_BIN`).
- `GET …/apps/icon` answers a missing icon with a bare 404.

## Differences that cannot be seen on the wire

- Icons are written as RGBA PNGs; the Rust host keeps the source's color type. Size, content and
  the 32 KiB cap are the same; the bytes differ (they differ between PNG encoders anyway).
- The Rust handlers run the scan and the Dock read on blocking threads; here the scan and icon
  reading are synchronous and the Dock tools and the helper are asynchronous child processes.

## Rust tests

10 Rust tests are translated one to one: the 7 of `computer_apps.rs` (`test/apps.test.ts`) and
`dock_route_lists_the_hosts_dock_and_serves_its_icons`,
`installed_apps_open_only_with_the_current_control_lease` and the `open_app` part of
`simulator_input_uses_the_lease_and_refuses_what_a_simulator_cannot_take` of
`computer_sessions.rs` (`test/dock.test.ts`). Not translated: `live_mac_dock_prints_json`, an
ignored macOS test that prints the real Dock when run by hand. Rust's `cfg(test)` statics
(`TEST_DOCK`, `LAUNCHED`, `set_catalog_for_test`) are a test `AppsHost`.
`test/routes.test.ts` checks that every route in module.json is served.
