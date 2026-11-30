# @cupola/store: Cupola's own tables inside T3's database

The non-chat tables of the Rust store (`crates/wonder-store`), ported for the modules in
`cupola/modules/*`. T3 owns chats: no chat, Project, message, approval or history table is here.

## Where the tables live, and why

In T3's own SQLite file (`<base-dir>/userdata/statev2.sqlite`), on T3's own connection, every object
named `cupola_*`.

- T3's migration list is a fixed array with no registration point, and T3 warns about any id in
  `effect_sql_migrations` its build does not know. So Cupola runs the same Effect `Migrator` with its
  own history table, `cupola_migrations` (`src/Migrations.ts`). T3's history stays what T3 wrote, and
  a newer T3 can add migrations without colliding with ours. No upstream file is edited.
- `src/t3.ts` builds the store on `SqlitePersistence.layerConfig`, the same Layer object T3's server
  builds. Effect memoizes a Layer by reference and hands the memo map to `Layer.launch`, so there is
  one connection: T3's pragmas, T3's migrations first, then ours. `test/t3.test.ts` proves it (the
  two `SqlClient`s are the same object) and fails if the Layer is made fresh.
- If a future T3 stops exporting that Layer, the store still works on a second connection to the
  same file (WAL, `busy_timeout`); that test is what will say so.
- A separate `cupola.sqlite` was not needed, and would have split device revocation and its push
  cleanup across two files.

One migration per table family (`src/Migrations/00N_*.ts`). Never edit one that has shipped; add the
next id and register it in `src/Migrations.ts`.

## Services

Import from `@cupola/store`; each is a `Context.Service` whose members are the Rust store functions
in camelCase, with the Rust source named above each.

| Service | Tables (`cupola_` + ) | Rust source |
| --- | --- | --- |
| `Devices.DeviceStore` | devices, sessions, action_nonces | `lib.rs` |
| `Push.PushStore` | push_registrations, push_routes, push_intents, push_outbox, push_presence, push_suppressed | `push.rs` |
| `LiveActivity.LiveActivityStore` | (the push tables and events) | `live_activity.rs` |
| `ComputerSessions.ComputerSessionStore` | computer_sessions, computer_control_leases | `computer_sessions.rs` |
| `Voice.VoiceStore` | voice_settings, voice_words, voice_panels, voice_usage_events, voice_transcript_entries, voice_transcript_threads | `voice.rs` |
| `HostName.HostNameStore` | host_name | `host_name.rs` |
| (no service) | agent_family_settings, chat_detail_overrides, agent_default_preferences, new_chat_defaults, hidden_models, provider_settings, provider_runtime_config, project_settings, computer_use_settings, wonder_skill_settings: the Rust host's settings tables. The migrations still create them and the upgrade (`cupola/migrate`) still fills them, but nothing on this host reads them: the phone's settings are T3's (`server.updateSettings`) since W18-PHONE-T3-RPC removed the settings module and `SettingsStore`. | `agent_settings.rs`, `default_models.rs`, `provider_runtime_config.rs` |
| `Sync.SyncStore` | sync_state, sync_journal, events | `sync.rs`, `lib.rs` |
| `Retention.RetentionStore` | replay_retention, replay_usage (and prunes sessions, action_nonces) | `retention.rs` |

- `layer` (`@cupola/store`): every service over a `SqlClient`, migrations first.
- `@cupola/store/t3`: the same on T3's connection. `cupola/server` provides it beside the modules,
  so a module's Layer may simply require a store service.
- `@cupola/store/testing`: `layerMemory` and `layerFile(path)`, a throwaway database with every
  table, also exposing `SqlClient` for raw checks. Use these in module tests.
- Errors (`Errors.ts`): `StoreSqlError`, `StoreRowNotFoundError` (sqlx `RowNotFound`),
  `StoreProtocolError` (sqlx `Protocol(reason)`), `StoreDecodeError`.

## What is deliberately different from Rust

- **Chat-table checks are the caller's now.** Functions that joined chat tables were ported only where
  the rest stands alone. The ones a module must know about:
  - `PushStore.distributePush` and `beginPushAttempt` no longer apply mute/follow levels, the Project
    root of a child task, or "is this approval/question still pending". The push module must apply
    that policy from T3's data before it calls them.
  - `push_preview`, `agent_notification_preview`, `approval_push_conversation`, `owned_activity` and
    `live_activity_thread_label` are not here (they read chats).
  - `ComputerSessionStore` has no `computer_conversation_allowed`; compare with
    `HOST_VIEW_CONVERSATION_ID` and ask T3 for the rest. `hasUnsafeUpdateWork` covers computer
    control only.
  - `SyncStore.commitEvent` journals and stores the event; the chat projections it made are T3's.
  - `DeviceStore.resetWorkspace` clears the tables of this store only.
- **Triggers left out** because they sit on or read a table that is not ported: the journal triggers
  on chat tables, `deleted_chat_blocks_*`, `push_approval`, `push_question`, `chat_notification_mute`,
  `visibility_project_settings_*`.
- **Nothing runs at open.** Rust's `Store::connect` pruned replay and ran the periodic cleanup; here
  the owner of the maintenance loop calls `RetentionStore.pruneReplay` and `runPeriodicCleanup`.
  Vacuuming is T3's (`persistence/DatabaseMaintenance.ts`), and Rust's `secure_delete = FAST` pragma
  is not set on T3's connection.
- **Transactions** all begin `BEGIN IMMEDIATE` (T3's client), where Rust sometimes used a deferred
  `BEGIN` on a pool of five connections. One connection means a read cannot run beside an open
  write transaction.
- **Corrupt integers** (negative or above 2^53 − 1 in a `u64` column) are a `StoreDecodeError`; Rust's
  `as u64` wrapped them.

## Known Rust quirks, kept

- `distribute_push` inserts a route even when its outbox insert is ignored.
- `record_voice_usage` (`INSERT OR IGNORE`) silently drops a row with an unknown `source`.
- A stale `acquire_computer_control_lease`, or a refused source rebind, rolls back the expiry sweep
  it had just written.
- `agent_default_preferences`, `hidden_models` and `provider_runtime_configs` never return a
  `t3agent` row, though one can be written.
- Byte-cap replay pruning deletes oldest first, so one oversized event evicts everything older.

## Tests

`test/*.test.ts`: every Rust test of these tables, under its Rust name (`it.effect("<rust_name>")`),
plus a few marked "Not a Rust test". Rust tests that had nothing left without chat tables, or were
upgrades of old Rust schemas, are not here.

    pnpm --filter ./cupola/store run test        # from clients/t3, with the pinned toolchain
