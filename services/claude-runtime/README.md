# Claude history readers

Read-only readers of Claude Code's own session files, and the projection that
turns them into Cupola's turn and item shapes. Nothing here starts a Query,
sends a prompt or writes a transcript. Two things use them:

- the upgrade from an earlier host
  (`clients/t3/cupola/migrate/src/claudeHistoryRuntime.ts`), which reads the
  history of the chats that host owned;
- the session fixture tools (`scripts/project-claude-fixtures.mjs`, run by
  `scripts/generate-session-fixtures.py`).

| File | What |
| --- | --- |
| `projection.mjs` | Claude's wire messages to Cupola items: tools, file edits, questions, task lists, background tasks |
| `project-history.mjs` | A session's messages to turns (`nativeTurns`), with wake turns, pastes and harness text handled |
| `session-file.mjs` | `ClaudeSessionFiles`: the transcript chain before the latest compaction and the per-task metadata beside it |
| `session-head-index.mjs` | `SessionHeadIndex`: the session heads of one project folder, newest first |
| `read-worker.mjs`, `read-workers.mjs` | One disposable process for the SDK's read APIs |
| `cooperative.mjs` | `ByteCache`, and walks that yield between short slices |

## Memory and responsiveness

Retained native records have a 24 MiB budget. These are conservative
retained-object charges, not RSS ceilings: active requests and V8's allocator
can use more. An entry charged above its whole budget replaces the other cached
entries and is held for 30 s of idle time, so its follow-up pages reuse one read.

Native JSONL is read in 64 KiB chunks, retaining only incomplete small records
between appends. The SDK's native read APIs (`getSessionMessages`,
`getSubagentMessages`, `listSessions`, `listSubagents`, `getSessionInfo`) run in
one disposable read process per owner, which exits after 30 s idle, 256 requests
or 512 MiB of reported memory. Only read APIs are exposed there. Closing the
owner cancels queued work and reaps its process.

Projection and JSON fingerprint walks yield between short slices. Fingerprints
cover the complete projected item list, including task-only changes.

## Project session list

`SessionHeadIndex` answers from an index of each project folder's session heads,
not from a fresh SDK walk per page. The SDK reads the head and tail of every
transcript to list a folder, so proving the end of a folder of 300 transcripts
with 17 chats cost about 0.6 s on every page that reached it. The index reads a
folder once, then validates every entry against its file's mtime and size on
each request (a `readdir` and a `stat` per file; no expiry): an added or grown
transcript is read again, alone, and a deleted one is dropped. Whether a
transcript is a chat (its first prompt's entrypoint) is kept per file version
too. Folders the index cannot find under the normal name, or larger than 20,000
files, are listed by the SDK.

## Checks

Run the synthetic contracts with `npm ci && npm test` from this directory. They
read synthetic files only; no Query, prompt or model call is made.
