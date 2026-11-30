# The upgrade runner and the table half

`@cupola/migrate` moves a Rust host's store into the TypeScript host on its first start
(plans/desktop-client/CUTOVER.md, sections 1 and 7). It is automatic; there is no command.

| File | What |
| --- | --- |
| `src/runner.ts` | `runUpgrade(options)` and `layer(options)`: detect `<old data dir>/wonder.sqlite3`, carry the identity files, run the table half, the settings half, then the history half (`UpgradeHistory`), recording each finished half in `cupola_upgrade` |
| `src/t3Settings.ts` | `keepWorkingPatch`: the old `project_settings` row's "keep working" choices as a T3 `ServerSettingsPatch` |
| `src/tables.ts` | `TABLES` (copied, in foreign-key order), `NOT_COPIED` (with reasons), `copyTables` over a read-only `OldStore` |
| `test/tables.test.ts`, `test/runner.test.ts` | Against a store built from `tests/fixtures/rust-host/store-migrations` itself (`test/runnerFixture.ts`), the Rust host's last schema |
| `test/runnerChild.ts` | The runner in its own process on T3's database setup; the killed-run test SIGKILLs it inside the copy |
| `test/runner-repair.e2e.ts` | The re-pairing proof against a Rust host's recorded data folder (`tests/fixtures/rust-host`) and the TypeScript host (bun; not part of `vp test`) |

## What later units can rely on

- **Where it runs.** `Upgrade.layer({ oldDataDir, dataDir, launches, attachmentsDir })` (`src/Upgrade.ts`,
  exported from `@cupola/migrate`) is the runner with both halves. It needs T3's `SqlClient`, `EventSinkV2`
  and `ProviderSessionRuntimeRepository`. Build it after `@cupola/store/t3` and before any module, so no
  route answers before the tables are filled. On a real install both directories are `WONDER_DATA_DIR`
  (`~/.cupola`) and `attachmentsDir` is `ServerConfig.attachmentsDir`. `test/runnerChild.ts` is the
  composition in a process of its own, and `test/upgrade.test.ts` runs it.
- **The server.** `cupola/server/src/upgrade.ts` runs it on every start of Cupola's host, in two calls:
  `deferHistory: true` before the host state and every listener (identity files and tables, so a phone
  paired to the Rust host is known at once), then the chats in the background on T3's own `EventSinkV2`,
  publishing the `host_upgrade` progress event (`cupola/modules/events/src/upgrade.ts`). The old data
  directory is `CUPOLA_UPGRADE_FROM` (default `WONDER_DATA_DIR`); provider runtimes are found when the
  chats start to move (`src/RuntimeDiscovery.ts`, below), or given as `CUPOLA_UPGRADE_LAUNCHES` (JSON
  `RuntimeLaunches`), which replaces discovery.
- **Provider runtimes on a default install** (`discoverLaunches`). The service starts the host with a bare
  PATH and no provider settings, so the runtimes are found as T3 finds its providers: T3's `fixPath` (PATH
  from the owner's login shell) on a copy of the environment; Codex is `codex` on that PATH through T3's
  `resolveCommandPath`, run as `codex app-server --stdio` (the Codex inside the ChatGPT app is not looked
  for: Cupola no longer supports it, 2026-11-17); Claude is
  `src/claudeHistoryRuntime.ts` on the host's own Node, when the Rust host's Claude journal
  (`<old data dir>/claude-runtime/sessions`) exists. That runtime answers the bridge's history wire from
  the journal (which Claude session and folder each chat is), T3's Claude history worker
  (`t3/src/claude-history-worker.ts`: the Claude agent SDK's `getSessionMessages`, which reads
  `CLAUDE_CONFIG_DIR` or `~/.claude`) and the bridge's own projection (`services/claude-runtime`
  `project-history.mjs`, `session-file.mjs`). The server logs what it found. A family not found moves from
  the old database alone.
- **One upgrade per data folder.** `runUpgrade` holds `<dataDir>/cupola-upgrade.lock` (created exclusively,
  holding its process id) from the moment it finds an old store until it returns. A second host on the same
  folder fails with `UpgradeBusyError` ("Another Cupola (process N) is already moving…"), writing nothing;
  a lock whose process is gone (a killed start) is taken over.
  `cupola/server/test/upgrade-start.e2e.ts` proves it against a Rust host's recorded pairing (`tests/fixtures/rust-host`).
- **The record.** `cupola_upgrade(half, source, finished_at, report_json)`, one row per finished half
  (`tables`, `t3-settings`, `history`). The runner creates it itself; it is not one of the store's
  migrations. A table made before `t3-settings` existed is rebuilt with its rows on the next start.
- **T3's settings.** The owner's "keep working" choices move from the old `project_settings` row into
  T3's own server settings, which the phone reads and writes with `server.updateSettings`:
  `resume_after_limit` → `autoResumeLimitedThreads`, `continue_after_restart` →
  `continueThreadsAfterServerUpdate`, `auto_archive_days` → `sidebarAutoSettleAfterDays` (0, off, is
  `null`), `auto_archive_on_merge` → `sidebarAutoSettleOnMerge`. A column an older store lacks is left
  at T3's default; `include_worktrees` has no T3 key and stays in `cupola_project_settings`. The runner
  writes them through T3's `ServerSettingsService` when that service is in its context (it is optional,
  so the runner's requirements do not change), after the tables and before the chats, and records
  `t3-settings`, whose report is `{ copied: <patch> | null }`. After that no start writes these keys
  again, so a change the owner makes in T3 stays. Without the service the half waits:
  `report.settings` is `pending`. An old store without the row is recorded with `copied: null` and
  nothing is written. A write T3 refuses (an administrator's locked setting, say) is logged, the half
  stays pending and the next start tries again; the start goes on. T3 keeps its settings in a file,
  so the write and the record are not one transaction: a start killed between them writes the same old
  values again on the next start.
- **History.** `Upgrade.layerHistory` is the chat half (README.md) as the runner's `UpgradeHistory`. It
  runs after the tables are finished and returns only when every chat has moved: a chat whose provider
  cannot be read is tried again in the same start and then moves from the old database alone, so a
  broken provider does not hold the start. Before any chat moves it checks the disk (README.md, "Free
  space"): short of room it fails with the space needed, which the server publishes as the
  `host_upgrade` `failed` message, and the next start checks again. Killed among the chats, the next start continues from the
  cursor. If chats still cannot be written it fails (`UpgradeHistoryError`, which names the first), the
  half stays unrecorded and the next start tries again. Its stored report is
  `{ projects, chats, items, passes }`. `runner.layer` alone, without the service, reports
  `history-pending`.
- **Progress.** `options.progress(half, done, total)`: once per table, then `history` with the chats
  moved of the chats the owner sees in a list ("Moving your chats… n of m"), ending at m of m.
- **Failure.** Errors are typed (`OldStoreError`, `TableCopyError`, `IdentityConflictError`,
  `UpgradeFileError`, `UpgradeStateError`, `UpgradeHistoryError`, `UpgradeBusyError`), each with a message for the user.

## Guarantees and how they are checked

| Guarantee | Check |
| --- | --- |
| A paired phone or Chrome keeps working: the same host key, installation id, device and session | `bun clients/t3/cupola/migrate/test/runner-repair.e2e.ts` |
| The server upgrades on start: the old device opens at once, chats reach T3's shell, progress events arrive, a second start does nothing, a killed start resumes | `bun clients/t3/cupola/server/test/upgrade-start.e2e.ts` |
| Every row of every copied table arrives exactly, u64 values above 2^53 included | `tables.test.ts` |
| Every Cupola table is either copied or listed in `NOT_COPIED` | `tables.test.ts` |
| A rerun is a no-op; a run killed inside the copy leaves nothing, and the next one finishes | `runner.test.ts` |
| The old "keep working" choices reach T3's settings keys once (0 days is off), only when the old store has the row; a later start never overwrites the owner's change; an older record table is rebuilt with its rows | `runner.test.ts` ("the keep-working …", "an old store without the settings row", "a record table from before the settings half") |
| One start moves the tables and every chat, item by item; killed among the chats, the next start finishes; a third does nothing | `upgrade.test.ts` |
| A provider that cannot be read does not hold the start | `upgrade.test.ts` |
| A Claude chat whose session file is gone moves with the bridge journal's items, else the old store's; a session file that is there still wins; each chat's source is logged | `upgrade.test.ts` ("a Claude chat whose session file is gone") |
| A disk without room for the chats: nothing of the history half is written, the reason names the space needed, and the next start moves them | `upgrade.test.ts` ("a disk without room for the chats") |
| User messages keep what the person typed; agent and tool items keep the provider's copy | `timeline.test.ts` |
| A default service environment finds Codex (login-shell PATH only; never a ChatGPT app's bundled one) and Claude (its journal and transcripts, through T3's SDK worker), and both families' chats get their provider items | `upgrade.test.ts` ("a default install") |
| Two upgrades on one data folder: the second stops with the reason and writes nothing; a killed run's lock is taken over | `upgrade.test.ts` ("two upgrades on one data folder") |
| The old database's files, modes and directory never change, even when the file is read-only | `runner.test.ts`, and the e2e's hashes |
| A different host key already in place stops the upgrade before any table is copied | `runner.test.ts` |

The old store is opened with `node:sqlite` `readOnly` and read in one read transaction, so the copy is
one snapshot. If the old host is still running and writing during the upgrade, writes after that snapshot
are not copied. The installer is expected to stop the old host first.
