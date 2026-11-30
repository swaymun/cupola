# Import chats from T3 Code (`src/t3import.ts`)

Settings → **Import chats from T3 Code**. Opt-in and safe to run again. It reads an existing T3 Code
home and brings its Projects and threads into Cupola's store. Run again, it also brings the turns
T3 Code added since to the chats it brought before ("Importing again"). There is no UI here. The phone and the
extension call one server method.

## Calling it

```ts
import * as T3Import from "<migrate>/src/t3import.ts";

// T3Import.layer needs SqlClient, EventSinkV2, ProjectionStoreV2, ProjectStoreV2,
// ProviderSessionRuntimeRepository, FileSystem and Path (Cupola's own store and platform).
const importer = yield* T3Import.T3Import;
const summary = yield* importer.run({
  t3Home: undefined,                    // default: T3CODE_HOME, else ~/.t3
  oldDatabasePath: "<old data dir>/wonder.sqlite3", // for t3_code_threads; optional
  attachmentsDir: config.attachmentsDir, // Cupola's attachment folder; without it no files are copied
});
```

`importer.preview(input)` counts what a run would bring now, without bringing anything:
`{ source, t3Home, sourceSchema, newChats, runningChats, threadsFound, alreadyImported, updatedChats,
archivedChats, emptyChats, notImported }`. `updatedChats` counts the chats an earlier import brought
that T3 Code has added runs to since ("N chats have new messages"). `newChats` uses the run's own rules (helper threads are not counted; they
go with their chat) and leaves out a chat the run could not read. `notImported` counts every thread
a run would not bring, by reason (see "Why a chat is not imported"). `archivedChats` and `emptyChats`
are parts of `newChats`: archived chats come over archived, and a chat with no run, message or turn
item comes over empty. It is cached until T3 Code's database file or its write-ahead log changes, or
a run ends; a thread's readability is remembered until T3 Code writes that thread again. `importer.run(input, onProgress)` calls `onProgress({ done, total })` at
the start (0 of m, m being the new chats plus the chats with new messages the offer showed) and
once per chat that came over, was brought up to date, or failed.

`importer.repair(input)` corrects chats an earlier import brought (see "A pruned event log") and
brings nothing new. It answers `{ threadsRepaired, eventsWritten }`. It reads T3 Code's database
only when a brought thread has not been checked yet, so calling it on every start costs one query.
Cupola's server calls it in the background when it starts.

**Served** by Cupola's server (`cupola/server/src/t3Import.ts`) to every paired device through the
sealed channel's `http.request`: `GET /api/v1/t3-code/import` (the offer, or the running import's
progress) and `POST` (starts one in the background). The answers are listed in that file and in
clients/chrome/extension/CONTROL.md. The server binds its own paths: `~/.t3`, the Rust host's
`wonder.sqlite3` in Cupola's data directory, and T3's attachment folder. It builds the importer on
T3's own `EventSinkV2` (`RuntimeLayer.layerEventSink`, shared by reference), so imported chats reach
T3's live streams.

`T3ImportRpcs` (`cupola.importT3Chats`, an Effect RPC group answering with the summary) is kept for
an Effect RPC server; none serves it, because Cupola's RPC socket is JSON-RPC and T3's own RPC server
is upstream's. Only one import runs at a time. A second caller waits for the first and then finds
nothing left to import.

### Summary

| Field | Meaning |
| --- | --- |
| `source` | `missing`: no `<home>/userdata/statev2.sqlite`; `ready`: it was read |
| `sourceSchema` | `older`, `current` or `newer`: T3 Code's database beside this server's migration list (see "A newer T3 Code") |
| `projectsFound`, `threadsFound` | What the T3 Code home has (deleted threads included) |
| `projectsImported` | New Cupola Projects created by this run |
| `projectsJoined` | T3 Projects whose folder already was a Cupola Project; their threads went there |
| `threadsImported` | Threads brought over by this run, helper threads and forks included |
| `chatsImported` | The same without helper threads: the chats a person sees in the list |
| `threadsAlreadyImported` | Threads an earlier run brought over; a second run reports them here |
| `threadsUpdated`, `chatsUpdated` | Of those, the threads this run brought up to date with T3 Code, and the chats among them that got new runs |
| `movedChatsArchived` | Chats the upgrade moved from the old host that this run archived, because T3 Code's own thread replaced them |
| `threadsRepaired` | Threads Cupola already had from T3 Code that this run corrected to what T3 Code records |
| `skipped[]` | `{ threadId, title, reason, detail?, helper? }`, where `reason` is one of the values below and `helper` marks a helper thread |
| `notImported[]` | `skipped`, counted: `{ reason, why?, chats, helpers }` |
| `unknownEvents` | Events of a type this server does not know, in the threads this run brought |
| `eventsWritten`, `attachmentsCopied` | What this run wrote |

Skip reasons:

- `linked`: a Cupola chat already is this thread, through the old host's `t3_code_threads` map,
  and the person has sent to it in Cupola since the upgrade moved it. `detail` is that chat's
  conversation id. An untouched moved copy does not count ("A moved copy steps aside").
- `in-cupola`: Cupola's store already has a thread with this id. When the same event created both
  (it is T3 Code's thread) and T3 Code has pruned its events, the run also corrects it, once.
- `same-session`: a Cupola thread of its own already continues this thread's provider session.
  `detail` is that thread's id. An untouched moved copy does not count.
- `running`: the thread is still running in T3 Code. The next run imports it.
- `diverged`: an earlier run brought the thread, and since then it went on both in T3 Code and in
  Cupola. The two histories are not merged; T3 Code's later turns stay in T3 Code.
- `deleted`: the thread was deleted in T3 Code.
- `failed`: the thread could not be read or written, and the next run tries again. `detail` begins
  `unreadable: <step>` when T3 Code's record could not be read (`unreadable: read the thread's
  events: <the error's first line, at most 200 characters>`) and `not written: <step>` when Cupola's
  store refused it. One failing thread never stops the others.

### Why a chat is not imported

The offer and the result both carry `notImported`: one entry per reason, with how many chats and
how many helper threads it holds. For `failed`, `why` names the step (`unreadable: read the
thread's events`) and never quotes a chat, so it is safe to show and to paste. Chats an earlier
import brought are not in it: the offer counts them in `alreadyImported`, the result in
`threadsAlreadyImported`.

- A thread whose Project was deleted in T3 Code counts as `deleted`: T3 Code no longer lists it.
- Archived and empty chats are imported, not skipped (`archivedChats`, `emptyChats`).
- Two T3 Code chats on one provider session both come over. `same-session` is only for a session
  a Cupola chat of its own already continues, never for a chat this import brought.

Cupola's server passes `newChats`, `updatedChats` and `runningChats` on today
(`cupola/server/src/t3Import.ts`); `notImported` reaches the phone and the extension once that file
passes it on too.

A helper (subagent) thread has the same outcome as its parent. A fork is a chat of its own. When its
parent is `linked`, the fork's lineage points at that Cupola chat, and `forkedFrom` is cleared
because the run it forked from is not in Cupola.

## Importing again

A chat a person keeps using in T3 Code after the import is brought up to date by the next run:

- **What changed.** `cupola_t3import_threads.source_sequence` holds the sequence of T3 Code's newest
  event of the thread when it was last brought. A larger one now means T3 Code wrote the thread
  since. (A thread an import before 2026-11-20 brought has no sequence on record; T3 Code's
  `updated_at` is compared with the time of that import instead, and the next run records the
  sequence.) A thread still running in T3 Code waits until it has ended there.
- **What to do** (`syncDecision`, by run id):
  - only T3 Code went on, or changed the thread's record (title, settled, archived): `update`. The
    events Cupola lacks are written (matched by event id), then the thread is brought to T3 Code's
    recorded state (`reconcile`, as for a pruned log). Records are matched by id, so no turn comes
    twice; T3 Code's state wins, its title and settled state included. The provider session's
    resume point (`provider_session_runtime`) is replaced with T3 Code's, unless a session is open
    on the thread in Cupola.
  - only Cupola went on: nothing to do.
  - both went on: `diverged`. Nothing is written.
- The offer counts the chats with new runs (`updatedChats`). A chat whose record alone changed is
  brought up to date by a run without being counted.
- Proven with T3's test provider for Codex and Claude (test "Importing again brings the turns T3
  Code added to a chat it brought before": the second turn runs in T3 Code after the first import,
  the next import brings it once, a third brings nothing), and live with Claude Haiku
  (`cupola/server/test/t3import-continue.live.ts`).

## A moved copy steps aside

The old host could run a chat through T3 Code (`t3_code_threads`). The upgrade moved its own copy
of such a chat into Cupola: the same provider session, the turns up to the upgrade, often archived.
T3 Code has the chat itself and every turn since. That copy used to keep T3 Code's thread out
(`linked`, or `same-session` when the old store is gone), so the chats a person was still using in
T3 Code never arrived.

- A copy is **untouched** when the upgrade's record names it (`cupola_migrate_chats`, `completed`)
  and every run it has is one the upgrade wrote (ids `migration:cupola:run:…`).
- An untouched copy does not block: T3 Code's thread comes over as itself, whole. Once it is
  complete the copy is archived (`thread.archived`; not deleted, the person can bring it back) and
  recorded in `cupola_t3import_superseded (thread_id, by_thread_id, archived, superseded_at)`.
- A copy the person has sent to in Cupola is theirs: it still blocks, as before.
- Measured on a copy of the owner's stores (2026-11-20): 213 chats (464 threads) were kept out
  this way; after the change every T3 Code thread is in Cupola (532 → 997), 254 copies stepped
  aside, 20 of them newly archived.

## How it reads and writes

- **T3 Code's database is never opened for writing.** It is copied with SQLite's online backup (the
  same way T3's own `initializeV2Database` copies a store) into a scratch folder. T3's migrations then
  bring an older copy up to this server's schema, so a home from an older T3 Code reads correctly. The
  copy is deleted when the run ends.
- **A newer T3 Code.** T3 Code Nightly can run ahead of the T3 this server is built on (19 migrations
  ahead of v0.1.10 on 2026-11-19; none ahead of v0.1.11 on 2026-11-20, so the Nightly fixture is an
  older home now and the newer path is tested on it staged as a later T3 Code,
  `test/t3importNightly.test.ts`). A home written by the previous stable release is
  `test/fixtures/t3-previous-release`, rebuilt in each pull. When the copy records a migration this server does not have (`sourceSchemaOf`:
  `newer`), nothing is run on it: no migration, no setup. The import reads only the tables and
  columns it and T3's stores name, and later migrations have added tables, columns and indexes beside
  those. An event of a type this server does not know is left out (T3's own `readAgentEvents` with
  `skipUnknownEventTypes`, as T3 replays to an older client) and counted in `unknownEvents`; that
  thread is then brought to the state T3 Code's projections record, the way a pruned thread is. A
  record this server cannot decode at all makes that one thread `failed` with `unreadable: …`.
- Reads go through T3's own `OrchestrationEventStore`, `ProjectionStoreV2`, `ProjectStoreV2` and
  `ProviderSessionRuntimeRepository` on that copy. They are built with a memo map of their own,
  because the shared one would return Cupola's stores.
- **Cupola's store is T3's event store**, so each thread's events are written as T3 Code wrote them,
  through T3's `EventSinkV2`. T3's projections, positions and live streams then rebuild the thread.
  Event ids are kept. Two kinds of event are changed: a `thread.*` event gets its Cupola Project, and
  a linked parent is remapped.
- Events are written in batches of 100. Each batch shares one transaction with its cursor row, so an
  import cut short is finished from the events the thread lacks and nothing is written twice.
- **An imported chat continues.** The thread's `provider-thread.updated` events carry its native
  session (Codex thread id, Claude session id), and T3 resumes from them: the next message sent in
  Cupola resumes the session T3 Code started. The `provider_session_runtime` row also comes over
  (status `stopped`, never replacing an existing row). Proven with T3's test provider: the first
  turn runs in a T3 Code home, the import brings it over, the second turn runs on Cupola's store,
  and the recording only matches when Codex is sent `thread/resume` with its thread id and Claude
  `query.open` with `resume: <session id>` (test "An imported chat continues in Cupola"; without the
  provider-thread events both fail).
- **A pruned event log.** T3 Code deletes events its projections cover (`ProjectionMaintenance`
  `pruneEventStore`, every six hours in a running T3 Code, on events older than a day). What
  survives of a thread is `thread.created`, each run's `running` update, its newest event and a
  few prompt anchors. How the runs ended, the turns and the messages are then only in the
  projection tables. T3 Code records how far it pruned (`event-log-pruned-through` in
  `orchestration_v2_projection_metadata`) and, below that mark, serves a snapshot instead of a
  replay. The import does the same:
  - a thread that began above the mark comes by its events alone, as before;
  - a thread that began at or below it gets its surviving events, and then the state T3 Code's own
    `ProjectionStoreV2.getThreadProjection` serves: one event per record Cupola lacks or holds
    differently (`stateEvents`: `run.updated`, `run-attempt.updated`, `turn-item.updated`, …, each
    carrying T3 Code's whole record, ids `t3import:state:<uuid>`), the thread's own record last.
    Turn items get T3 Code's positions (`orchestration_v2_turn_item_positions`) first.
  - The thread keeps its Cupola Project, lineage and fork origin. A provider thread that belongs
    to a helper thread comes with that helper.
- **Repair.** The import before 2026-11-18 read the events alone, so on a pruned home it left
  finished runs "running" and chats nearly empty. A thread with a completed import record and no
  row in `cupola_t3import_reconciled` is corrected the same way, once: by `repair` when the server
  starts, or by the next `run`. No thread or event is duplicated (records are matched by id), and
  T3 Code's state wins. Two exceptions:
  - a thread still running in T3 Code waits until it has ended there;
  - when the chat went on in Cupola (it has runs T3 Code does not), only records of the runs both
    have are corrected, and the thread's own record (title, pins, active provider thread) is put
    back as Cupola had it. T3 Code runs Cupola lacks are not brought.
- User-message attachments are copied from `<home>/userdata/attachments` into Cupola's attachment
  folder, under the same name T3 serves them by.
- A T3 Project is created in Cupola with its id, title, folder, default model, icon, scripts, pin,
  archive, env mode and auto-pull. If Cupola already has an active Project on the same folder (Cupola,
  like T3, allows one per folder), the threads join that Project instead.

Cursor tables, with their own migration history in `cupola_t3import_migrations`:

- `cupola_t3import_projects (source_project_id, project_id, joined, imported_at)`
- `cupola_t3import_threads (thread_id, project_id, state importing|completed, events_written, updated_at, source_sequence)`
- `cupola_t3import_reconciled (thread_id, events_written, reconciled_at)`: threads brought to the
  state T3 Code records. Every newly imported thread gets a row; a thread the old import brought
  gets one when it is corrected (or found to need nothing).

## Known gaps

- A chat that went on in both apps since it was brought (`diverged`) is not updated: its later T3
  Code turns stay in T3 Code. Bringing them over would merge two histories on one provider session.
- Bringing a chat up to date takes T3 Code's title, pins and settled state over a change made in
  Cupola since, as the one-time repair does.
- A chat still running in T3 Code is not brought up to date until it has ended there, and the offer
  does not count it.
- An archived moved copy stays in the archive beside T3 Code's thread; nothing deletes it.
- T3's own reactors see imported events as they are written (the import uses T3's live event
  sink). One of them, `DelegatedTaskQuestionReactor`, answers a helper's pending question by
  sending a message to its parent chat. On the owner's copies it never got that far (120 attempts,
  each ended "No orchestration projection exists", and no run was started), but nothing in the
  import prevents it for a helper whose question is still pending.
- The repair adds and corrects records; it removes none (except a detached provider session). When
  Cupola's own start-up recovery had already ended a "running" run and left records of its own for
  it, those stay beside T3 Code's.
- A pruned thread's command receipts, checkpoint rollback requests and pull-request link events
  are not in T3 Code's projections of the thread, so they do not come over.
- A provider session shared by several threads (Codex) is written once per pruned thread.
- A fork of a `linked` chat shows only its own turns. The turns it inherited belong to the linked
  chat, which Cupola moved from the old store under different ids.
- A home that only has T3's pre-0.1.0 `state.sqlite` (no `statev2.sqlite`) reports `missing`.
  Opening T3 Code once upgrades it.
- The offer reads and decodes every thread a run would bring (once per thread, until T3 Code writes
  it again), so it knows the unreadable ones. It does not write, so a thread Cupola's store would
  refuse is still offered; the run then says `not written` and the next import tries again.
- The first offer after the server starts takes as long as copying T3 Code's database and reading
  its threads: about 11 s for a home with 999 threads (measured 2026-11-19, a loaded MacBook), of
  which the copy and the thread list are about 10 s.
- A newer T3 Code could change the meaning of a column or record this server reads without
  renaming it. Nothing detects that; the Nightly fixture is the check, and it is as old as its
  `VERSION` file.

## Tests and fixture

### T3 Code Nightly (`test/t3importNightly.test.ts`)

`test/fixtures/t3-nightly/statev2.sqlite` is a home the installed T3 Code Nightly wrote itself
(`VERSION` beside it names the build and its migration count). `build.sh` in that folder rebuilds
it on a Mac that has the app: Nightly's bundled server on a throwaway home, a throwaway `HOME` and a
free loopback port, telemetry off, Projects and threads made with Nightly's own CLI (`t3 project
add|remove`, `t3 thread start|send`). The only agent on its `PATH` is `kiro-cli-stub.py`, a scripted
stand-in that answers T3's Kiro driver over ACP: no network and no model. The home has four Projects
(one removed) and five chats (one deleted with its Project); one chat has three turns with a tool
call, a plan and a file change.

    bash cupola/migrate/test/fixtures/t3-nightly/build.sh                       # from clients/t3, macOS
    pnpm --filter ./cupola/migrate exec vp test run test/t3importNightly.test.ts

The tests: every chat comes over with the runs, messages and turn items Nightly stored (compared
row by row with plain SQLite); each reason a chat is not imported is counted in the offer and the
result (staged on copies of the fixture with SQL); an event of an unknown type is left out and the
chat still ends as T3 Code records it; two chats on one provider session both come over.

`node test/support/t3home-cli.ts preview <home>` prints the offer for any T3 Code home against an
empty throwaway Cupola store: counts and reasons only.

### The pinned T3 (`test/t3import.test.ts`)

`test/t3import.test.ts` runs against a T3 Code home that upstream T3 builds itself.
`test/support/t3importFixture.ts` runs T3's OrchestratorV2 with T3's test provider (recorded sessions,
no model calls) against a file-backed `<home>/userdata/statev2.sqlite`, and creates the Projects with
T3's `planProjectCommand`. The home has six Projects and ten threads: Codex, Claude, Codex with a
helper, Kiro with a fork, Grok with two helpers, and an ACP registry agent. The ACP thread's first
message carries an image. The recorded session never saw that image, so the replay rejects the frame
and T3 records both runs as failed. The message and its image are stored the way T3 stores any send.
(A replay's transcript must match frame for frame, so the image can't ride on a recorded success.)

    pnpm --filter ./cupola/migrate exec vp test run test/t3import.test.ts   # from clients/t3, pinned toolchain

The full test compares every imported thread's whole projection with T3 Code's own, checks the offer's
count and the progress against what the run brought, runs the import a second time and expects
nothing new. Another adds a chat to the home after an import (`extendT3Home`, `LATER_VARIANT`) and
expects the next offer and run to bring only that one.

Two tests run on a home T3 Code pruned (`compactT3Home`: T3's own `pruneEventStore`, twice, a day
apart on the test clock). The first imports it and expects every thread's runs, and its whole
projection, to equal T3 Code's; a chat started after the pruning comes by its events alone. The
second starts from the store the old import left (`seedOldImport`) and expects `repair` and a rerun
to correct it without a new thread or a repeated event. They leave
`clients/t3/.check/t3import-compacted-acceptance.txt` and `t3import-repair-acceptance.txt`.
`cupola/server/test/t3import-repair.test.ts` starts the real server on such a store.

`test/support/t3home-cli.ts` builds the same homes for tests outside this package (`build`, `later`,
`compact`, `old-import`), such as Cupola for Chrome's browser test. It leaves its counts and its thread-by-thread table in
`clients/t3/.check/t3import-acceptance.txt`.
