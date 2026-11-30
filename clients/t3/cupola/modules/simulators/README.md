Owns iOS simulators on this Mac: list, boot, shutdown, settings, appearance, content size, language, apps, permissions, URLs, screenshots, hinge, orientation.

Ported from crates/wonderd/src/simulators.rs (`src/simulators.ts`: the `Simulators` actions, each one exact
`xcrun simctl` argument vector with validated arguments, a timeout and bounded output; `src/index.ts`: the 13
phone routes, which extract the path, then the JSON body, then require a paired device, as axum does). The
private CoreSimulator capture of the computer view stays in the Swift helper (`computer-screens`).

- `SimulatorsService`: `Simulators.onThisMac(process.platform, HOME)` on macOS, unavailable elsewhere
  ("Simulators work on a Mac with Xcode."). `makeListJson` is the list outside agents read too (`mcp_http`).
- Cupola's test simulators ("Wonder Control …") are refused under a `scripts/wonderctl` lease
  (`~/Library/Caches/wonderctl/simulator-lease.json`), the nightly's always; boot and shutdown refuse all of them.
- The Duo posture helper is built from apps/ios/control/rig into `~/Library/Caches/wonderd/simrig/<digest>`.

Tests: `test/simulators.test.ts` (simulators_tests.rs translated; a recording runner stands in for simctl).
Oracle: `tests/oracle/simulators/` (macOS only; a scripted xcrun, tests/oracle/FORMAT.md "Platform scenarios").
