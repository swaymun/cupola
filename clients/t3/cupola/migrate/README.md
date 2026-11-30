# @cupola/migrate: old chats and Projects into T3's event store

The chat half of the automatic upgrade from the Rust host. It reads the old store
(`<old data dir>/wonder.sqlite3`, `crates/wonder-store`) and each chat's provider history, and writes
Projects, threads, runs and turn items as T3 events. Nothing user-facing starts it: the upgrade runner
calls it. The non-chat tables (devices, push, settings) are another unit's.

## Calling it

The server builds the whole upgrade, both halves, as one Layer (runner.md):

```ts
import { Upgrade } from "@cupola/migrate";

Upgrade.layer({ oldDataDir, dataDir, launches, attachmentsDir: config.attachmentsDir, progress });
```

The chat half by itself:

```ts
import { HistoryMigration, layer, ProviderHistory } from "@cupola/migrate";

// layer needs SqlClient, EventSinkV2, ProviderSessionRuntimeRepository and ProviderHistory.
const migration = yield* HistoryMigration;
yield* migration.changes.pipe(Stream.runForEach(show), Effect.forkScoped); // "Moving your chats… n of m"
const summary = yield* migration.run({
  oldDatabasePath: "<old data dir>/wonder.sqlite3",
  oldMediaDir: "<old data dir>/project-media", // user-message attachments are copied from here
  attachmentsDir: config.attachmentsDir,       // T3's attachment folder
});
```

- `ProviderHistory.layer(launches)` says how to start each provider's runtime, per old agent family:
  `{ codex: { command, args: ["app-server", "--stdio"] }, claude: { command: node, args: [bridge, "--state-dir", dir] }, … }`,
  with `providerStore` set to the store key that runtime serves. A family with no launch moves from the
  old database alone. `ProviderHistory.layerNone` is no runtimes at all. `RuntimeDiscovery.discoverLaunches`
  finds them on a default install (runner.md): Codex as T3 finds it, Claude through `src/claudeHistoryRuntime.ts`.
- `run` returns `{ ran, complete, projectsMoved, chatsMoved, helperChatsMoved, itemsMoved, eventsWritten, waiting, sources }`.
  `sources` counts the chats this run moved by where their history came from: `store`, or
  `<family>:<source>` (`codex:provider`, `claude:session`, `claude:journal`). Each chat is also logged
  ("A chat's history was read": its id, source and item counts, never its text).
- `run` fails with `NotEnoughSpaceError` (`src/DiskSpace.ts`), before it writes anything, when the disk
  holding the new store has less free space than the chats still to move need (below).
  `complete: false` means some chats wait for another call (`waiting` names them and why).
  After a complete run every later call returns `ran: false` without opening the old database.
- `progress` is the current `{ phase, chatsTotal, chatsMoved, projectsTotal, projectsMoved, itemsMoved }`;
  `changes` is every change from then on. `chatsTotal` counts the chats the owner sees in a list; helper
  chats move with their parent and are not counted.

`test/support/migrate-cli.ts` runs it in a process of its own (the kill test uses it; it is also the way
to try it by hand against a fixture).

**One Project per folder** (`src/ProjectMerge.ts`). The old host let a person keep several Projects on
one folder; T3 has one. After the chats have moved, and on every start, Projects that share a folder
are merged into one: the others' threads move to it (`thread.metadata-updated` with the kept
Project's id) and the emptied Projects are deleted as T3 deletes a Project. Projects with no folder
(`/`) stay separate. Measured on a copy of the owner's store (2026-11-20): 2 folders, 5 Projects
removed, 59 threads moved.

## What it reads

| Source | How |
| --- | --- |
| Old store | Read only (`node:sqlite` `readOnly`, `query_only`). `projects`, `project_roots`, `conversations`, `project_conversations`, `runtime_bindings`, `subagent_ownership`, `thread_delegations`, `project_runtime_history`, `history_entries` with `messages`, `assistant_messages`, `message_attachments`, `conversation_files`. A store from an older Cupola, without the newest tables and columns, is read too. |
| Provider history | Over the runtime protocol the Rust host uses (`crates/wonder-app-server`): one JSON object per line, `initialize`, `initialized`, `thread/turns/list`, then `thread/items/list` in ascending pages of 100, with the host's refusals (oversized page, repeated or empty cursor, runtime gone). The runtime reads the provider's session files, exactly as for `refresh_runtime_history`; this code never parses them. |

Turns made on the computer are only in the provider's files, and the store's copy of the rest is cut
down (no reasoning text, tool output capped at 16 KiB, paths rewritten). So where a provider item
exists it is used as the provider gave it, and the store supplies what only it knows: the owner's own
sends and their attachments, approvals, terminal errors, queued sends, and sessions the chat left.
Left sessions the old host still owed a read (`history_import_before_ms`) are read from their provider
and placed before the switch, as `import_left_history` does.

**User messages keep what the person typed.** A provider's copy of a user message can carry context its
client added (an XML-tagged block before the owner's words, or text around them); the Rust host showed
that copy. Here a user message takes its words from the owner's send (`messages.body`) or, failing that,
the store's copy of the item, and keeps the provider's other blocks (images) and ids. A send is matched
to a provider echo without a client id when the echo contains its words. Agent and tool items stay the
provider's copy (whole tool output, no 16 KiB cap or path rewriting).

**Claude chats whose session file is gone.** `src/claudeHistoryRuntime.ts` reads Claude's session file
when it is there and readable. Otherwise it answers with the bridge journal's own turns (what the bridge
shows before a session starts), and when the journal has no items either it refuses the chat, which then
moves from the old store's `history_entries` after `providerAttempts` (what the Rust host showed).

**Free space.** Before any chat moves, `run` estimates what the chats still to move need: 3 × the bytes
of their provider history files (Codex rollouts under `$CODEX_HOME`, Claude transcripts under
`$CLAUDE_CONFIG_DIR/projects`, found by id without reading them) + the old store's share for those
chats + a 1 GiB reserve, and compares it with `statfs` on the new store's folder. Short of it, nothing
is written and the error says how much is needed; the runner leaves the half unrecorded, the server
publishes it as the `host_upgrade` `failed` message, and the next start checks again. The factor 3 is a
guess (DiskSpace.ts header); the measured case it must cover is a 10.4 GiB store from a 625 MB one.

Helper threads (subagents) come from `subagent_ownership`, and also from the parent's own items: the
old host recorded a helper only once the owner opened it, so a helper the provider still has is moved
under the conversation id the host would have given it (`child_conversation_id`).

## What it writes

Through T3's `EventSinkV2`, so T3's projections, item positions and live streams treat the events like
any others. Ids are derived from the old ids (`migration:cupola:…`); a thread keeps its old
conversation id and a Project its old id.

| Old | T3 |
| --- | --- |
| Project | `project.created` (title, primary folder); pinned → `pinnedAt`; left out of the list → `archivedAt` |
| Chat | `thread.created`, and a closing `thread.metadata-updated`. Title, model, effort, permission mode (`access_mode` + `claude_approval` → `runtimeMode`), plan mode, worktree folder, pinned, unread (`lastVisitedAt: null`), archived, settled |
| Helper or delegated chat | A thread with `lineage.relationshipToParent: "subagent"`; a runtime helper has `creationSource: "provider"` |
| Provider session | `provider-thread.updated` and a `provider_session_runtime` row with the resume cursor (Codex and Claude), so the next message resumes the same session. Skipped when another T3 thread already owns that session |
| Turn | A run (`run.created`, final status). A turn with no user message joins the run before it; with none before it, its items stand before the first run |
| Item | One `turn-item.updated` each; user and agent messages also a `message.updated` |

| Old item | T3 turn item |
| --- | --- |
| `userMessage` (and `messages` rows) | `user_message`, attachments as `ChatAttachment` |
| `agentMessage` (and `assistant_messages` rows) | `assistant_message` |
| `reasoning` | `reasoning` (summary and content) |
| `plan` / `taskChecklist` | `proposed_plan` / `todo_list` |
| `commandExecution` | `command_execution` (whole output, exit code) |
| `fileChange` | `file_change` (paths, operations, diffs, line counts) |
| `webSearch` | `web_search` |
| `mcpToolCall`, `dynamicToolCall`, `functionCallOutput`, `imageView`, `imageGeneration`, `sleep` | `dynamic_tool` (name, input, output) |
| `collabAgentToolCall` (spawn), `subAgentActivity` | `subagent`, linked to the helper's thread |
| other `collabAgentToolCall` tools | `dynamic_tool` `agents.<tool>` |
| `contextCompaction` | `compaction` |
| approval events | `approval_request` (`completed`, or `cancelled` when nobody answered) |
| `terminal_error`, `error` | `error` |
| `hookPrompt`, `taskNotification`, `providerSwitch`, review mode | `system_notice` |
| anything else | `dynamic_tool` named `cupola.<type>` with the whole item as input |

Nothing migrated is left running: a turn or item that was still live when the old host stopped is
`interrupted`, and a send the old host still held in its queue is a `cancelled` run.

## Resuming

`cupola_migrate_state`, `cupola_migrate_projects` and `cupola_migrate_chats` (own migration history in
`cupola_migrate_migrations`, as `@cupola/store` does) are the cursor.

- Events are written in batches of 100, each in one transaction with the chat's cursor row. A chat is
  `completed` in the transaction that writes its last event.
- A run that stops anywhere is continued by calling `run` again: finished chats are skipped, and a
  chat cut short gets the events it lacks (found by event id), so nothing is written twice.
- A chat whose provider cannot be read waits for the next call; after `providerAttempts` failed reads
  (default 3) it moves from the old database alone, with `history_source = 'store'` and the reason in
  `last_error`. One chat failing never stops the others.
- Helpers found through a provider are recorded in the cursor, so a resumed run still moves them.

## Known gaps

- Chats with no Project (old `conversations` rows without a `project_conversations` ancestor) are not
  moved; the old app did not show them either.
- Not carried: the send queue as a queue, pending approvals and questions as answerable requests,
  notification level, detail level, service tier, T3 Code titles, fork links, pull request links, goals,
  file pins, rewind state (rows a rewind hid stay hidden, as before).
- Only user-message attachments are copied. Images inside tool results and `imageView` items keep their
  old path or file id and no bytes. `mention` blocks of a user message are not kept as structure (the
  text still names the file).
- `turnDiff` and `promptSuggestion` rows are not items (the old app showed neither as one).
- Chats T3 Code ran (`opencode-t3:`, `cursor-t3:`, `t3agent-t3:` threads) are not read from T3 Code's
  feed; they move from the store's copy. The T3 Code import unit owns T3 Code's own data.
- Provider items are stored as the provider gave them. The old store's redaction and path rewriting
  are not applied, the same as for a chat T3 runs itself.
- A Project keeps only its primary folder: a T3 project has one workspace root.
- The provider turn's token usage and per-turn model are not carried.

## Known Rust quirks, kept

- A provider item with no status is `completed`, except thinking and compaction, which take what
  their clocks prove (`history_item_lifecycle`).
- A provider turn's finish before its start is dropped and the start kept (`native_turn_timing`).

## Fixtures and tests

Never the owner's data. `test/fixtures/sessions/{codex,claude}.json` are slices of the repository's
synthetic session-replay fixtures (`scripts/session-fixtures.md`), read through the prepared replay
runtimes by `test/fixtures/build-session-fixtures.py` (its header has the commands).
`test/support/oldStoreFixture.ts` builds an old store from every Rust store migration (`tests/fixtures/rust-host/store-migrations`) and
rows shaped like the Rust host's, and writes down what it put in; `test/fixtures/runtime.mjs` serves
the provider side over the real wire.

    pnpm --filter ./cupola/migrate run test        # from clients/t3, with the pinned toolchain

The full-move test leaves its counts and its chat-by-chat comparison in
`clients/t3/.check/migrate-acceptance.txt`.
