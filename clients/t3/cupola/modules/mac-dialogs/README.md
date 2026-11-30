Owns macOS dialogs waiting for the person at the Mac while a turn runs (privacy prompts, passwords, download confirmations).

Ported from crates/wonderd/src/mac_dialogs.rs. No route of its own: it fills the seam `computer-screens` left for it.
Cupola never brings a dialog's window forward or crops to it (`raise_dialog_source` is not ported, owner
2026-11-17): the phone's alert opens the computer's main screen.

- `src/dialogs.ts`: one `--watch-dialogs` line to a snapshot (`dialogSnapshot`), the grouped notice (`snapshotFor`),
  and the host state the Rust module keeps in statics (`MacDialogs`): the windows, whether a snapshot is known,
  and the computer alert (`syncComputerPush`: the `mac_dialogs` activity event per change, one external push
  `mac-permission:computer:<uuid>` per description, withdrawn when superseded or closed).
- `src/watcher.ts`: the watcher loop (`startWatcher`; poll, first-snapshot timeout, doubling retry capped at 60 s,
  reset after 30 s of valid service, a dialog expires 30 s after it can no longer be verified). It checks once at
  start, turn or not, so the count is known (the Rust loop waited for a turn: a host with none answered
  "Checking the computer's dialogs." for as long as it ran). A helper that fails before any snapshot sets
  `MacDialogs.unavailable` to a plain reason (`unavailableReason`), which the count route answers, and is retried
  with the doubling delay until a snapshot clears it. A Mac host without the helper answers computer viewing's
  off reason.
- `src/running.ts`: running turns are T3's live threads (its shell stream; queued counts, as in Rust).
- `src/index.ts`: `wire` sets `computer-screens`' `observeMacDialogs`;
  the watcher runs on macOS with a computer helper.

Not wired yet: `push`'s `PushSources.macDialogCount` still answers 0, so the push module drops a
`mac-permission:computer:` alert at delivery (its preview needs the count). Wiring it is a change in `push`.

Tests: `test/dialogs.test.ts` (the Rust tests translated; the watcher runs real helper scripts with scaled timing).
Oracle: `tests/oracle/mac-dialogs/` (macOS only; tests/oracle/gaps.json says what is not recorded).
