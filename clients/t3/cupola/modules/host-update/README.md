# host-update

Restarting the host for an update: what would be interrupted, the durable pause, cancel, and
continuations after restart. `ported: true`. Also Cupola's own releases: the feed, the check and the
verified download that `cupola update` (cli/src/update.ts) installs.

| What | Where |
| --- | --- |
| The release feed, `newer`, HTTPS-only fetches and redirects, the SHA-256 verified download, safe unpack, the release's `SHA256SUMS` (crates/wonderd/src/headless/main.rs `update_feed`, `trusted_url`, `download_verified`, `unpack_release`) | `src/release.ts` (also `@cupola/module-host-update/release`, for the CLI) |
| `GET /api/v1/host/update`: `{ version, latestVersion, available, command }`, the Rust `host` entry's shape (`provider_updates.rs host_entry`), for the extension's pill and Settings, plus `notes`, `canInstall` and `progress`; `POST /api/v1/host/update/install` | `src/updateRoute.ts` |
| Install update from a device: starting this release's own `cupola update` outside the host, and the progress file it writes | `src/install.ts` (also `@cupola/module-host-update/install`, for the CLI) |
| `GET /api/v1/host/update/work`, `POST …/prepare`, `POST …/cancel` (RPC `update.work`, `update.prepare`, `update.cancel` through rpc-core) | `src/index.ts` |
| The lease, the pause flag, `claim_guard`, `dispatch_guard`, `admits_work` (`update_admission.rs`) | `src/admission.ts` |
| `pause`'s unsafe-work check, the chat-runtime seam (`update_handoff.rs`) | `src/handoff.ts` |
| Translated Rust tests | `test/admission.test.ts` |

## Cupola's own updates

T3 updates itself from npm; that path stays refused for devices (t3-socket's allow-list has no
`server.updateServer`). Cupola updates from its own feed, the Rust host's, unchanged:

    <feed>/stable.json | nightly.json | versions/<v>.json
    { "version": "0.9.1", "artifacts": { "<os>-<arch>": { "url": "<relative to the manifest>", "sha256": "<64 hex>" } } }

`<os>-<arch>` is Rust's (`linux-x86_64`, `linux-aarch64`, `macos-aarch64`, `windows-x86_64`). The feed is
`CUPOLA_UPDATE_URL` (or `WONDER_UPDATE_URL`), else the install receipt's `feed`, else root install.sh's
default (`https://github.com/swaymun/cupola/releases/latest/download/`); HTTPS, or HTTP on loopback. A
download counts only when its SHA-256 is the manifest's; a Linux release must then match every line of its
own `SHA256SUMS` (and list every file), say it is that version in `release.json`, and run as it
(`bin/cupola version --json`). The Mac app must carry Cupola's bundle id and team signature, pass
Gatekeeper, and say that version in `Info.plist`. How the CLI applies, restarts and rolls back:
cli/PACKAGING.md, "Update".

`version` everywhere is Cupola's own release version: rpc-core's `RELEASE_VERSION`, which every packager
sets from the build's version (`__CUPOLA_RELEASE_VERSION__`; the Mac's `WONDER_BUILD_VERSION`). T3's version is
never shown as Cupola's. An update is offered only when the feed's release is later (`newer`); an older or
equal one offers nothing, and the extension and the phone compare the two versions themselves as well. A host
run from a source checkout is no release: it reads no feed and answers
`{ version, latestVersion: null, available: false, development: true }` (the placeholder `0.1.0` would make
every published release look newer). `CUPOLA_SOURCE_RELEASE_VERSION=2.0.6` starts a source checkout as a
named release, for tests and previews; a packaged host ignores it.

`GET /api/v1/host/update` reads the feed at most hourly (five minutes after a failure) and answers
`latestVersion: null` when it cannot. Any paired caller may read it. `GET /api/v1/providers`, where the phone
read this entry from the Rust host, is not served by the fork: the phone asks this route first.

## Install update from a device

`POST /api/v1/host/update/install` (the owner or a paired device; Cupola for Chrome's Settings → About →
Updates) runs what `cupola update` does by running it: this release's own `lib/cli.mjs update --json`
(`cliEntry`), started by the host as a process of its own, because the update stops and restarts the host.
Under a systemd service (`INVOCATION_ID`) it runs in its own scope (`systemd-run --user --scope`), since
`systemctl --user stop` ends every process in the service's cgroup; elsewhere it is a new session
(`detached`), outside the process group the supervisor and launchd stop. Its output goes to
`<data>/headless/update.log`.

The updater writes each step to `<data>/headless/update-progress.json` (`CUPOLA_UPDATE_PROGRESS` names it;
cli/src/update.ts `progressFile`): `checking`, `downloading`, `verifying`, `restarting`, then `done`,
`upToDate` or `failed` with its own `reason` (and `rolledBack`). The host serves it as `progress` on
`GET /api/v1/host/update`: the old host until it stops, the new release after it starts, so a device that
reconnects reads how the update ended. An end is told for 30 minutes; an updater whose process is gone before
an end failed (a crash, a reboot), and the file is rewritten to say so. When the updater refused before its
first step (an install `cupola update` cannot replace, as a source checkout), the host writes its `--json`
error's message when it exits. A second install while one runs is 409; a host run from source has nothing to
install (409, `canInstall: false`). The release's notes are the manifest's optional `notes` (relative to it),
else the public feed's releases page, else none.

Not yet: an update that would pause agents at work asks for `--yes` in a terminal; the device's install runs
without it, so it stops with that sentence (no chat runtime is wired into `UpdateWork` yet, so none is counted
today).

## The chat runtime is a seam

`update_handoff.rs` paused the Rust host's own chat runtime: it listed running Codex/Claude turns,
saved a continuation per turn (`update_handoffs`, `update_turn_settings` in wonder-store),
interrupted them, and continued them after the restart. In the fork the chats and their
runtimes are T3's, and Cupola's store has no chat tables (cupola/store README). So:

- `UpdateWork` (`src/handoff.ts`) is what the chat side must provide: `runningReplies`,
  `hasUnsafeChatWork` and `pauseChat(request)`.
- `layer` uses `layerNoChatRuntime`: nothing runs, nothing is unsafe, the pause does nothing.
  Until a unit wires T3's turns into `UpdateWork`, an update does not pause or continue T3 turns.
- The computer-sharing part of "unsafe work" is real: `ComputerSessionStore.hasUnsafeUpdateWork`.
- `guardNewWork` (Rust's `guard_new_work` middleware) is exported; rpc-core's router has no
  middleware hook, so the routes that admit work (`admitsWork`: computer sessions, and T3's chat
  sends) must call it around their handler when they are ported.

## Rust tests

Ported, under their names (7): update_admission.rs `gate_covers_all_work_admissions`,
`preparation_waits_for_admission_and_preserves_queued_work` (without the chat-queue assertion: that
queue is T3's), `lease_blocks_admission_until_cancel_or_expiry`,
`prepared_update_rejects_goal_mutation_but_allows_goal_clear` (through `guardNewWork`; the goal
routes are T3's), `work_report_is_local_owner_only_and_pauses_nothing`,
`background_dispatch_waits_for_cancel_and_remote_clients_have_no_update_authority`; update_handoff.rs
`update_refuses_work_that_started_after_the_owner_was_asked` (running replies from a test
`UpdateWork`).

Not ported (18), because each drives the Rust host's own chat runtime (its Codex replay runtime,
`messages` rows, native thread history, `continue_after_restart`, `recover`, `terminal`), which the
fork does not have: `restart_continues_same_receipt_with_frozen_policy_and_no_original_replay`,
`a_reply_a_crash_cut_off_continues_only_with_the_setting_on`,
`a_stop_survives_a_host_restart_and_is_never_continued`,
`turning_continue_after_restarts_off_settles_continuations_not_yet_sent`,
`turning_continue_after_restarts_off_keeps_a_continuation_already_being_sent`,
`a_reply_that_keeps_crashing_is_continued_at_most_twice`,
`manual_stop_and_natural_completion_never_continue`,
`cancelled_install_resumes_on_existing_host_and_unmarked_stop_does_not`,
`lost_acceptance_response_reconciles_once_without_duplicate`,
`native_children_continue_with_inherited_settings_before_the_parent`,
`archived_parent_never_resumes_its_native_children`,
`revoked_write_root_is_not_restored_by_update_continuation`,
`stopping_parent_cancels_its_paused_native_children`,
`automation_stays_running_through_pause_and_finishes_on_the_continuation`,
`continuation_is_hidden_and_original_bubble_keeps_its_turn`,
`native_goal_or_background_command_defers_before_interrupting`,
`retained_journals_are_not_loaded_work_but_a_loaded_turn_still_waits`,
`ambiguous_submission_and_unknown_work_fail_closed`. They are the contract for whichever unit
implements `UpdateWork` over T3's turns. `claude_access_compares_owner_choices_not_policy_format`
(`same_claude_access`, comparing a paused Claude turn's frozen policy with today's) belongs with them: its
port had no caller here and was removed (W18-PURGE-DEAD).

## Differences

- The lease expiry uses Effect's `Clock` (wall clock in production) where Rust used `Instant`.
