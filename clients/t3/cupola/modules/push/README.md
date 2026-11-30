# push

Push notifications: config, registration, revocation, routes, the preview encryption, the sending
loop, and where notifications come from. Ported from `crates/wonderd/src/push.rs` and
`external_push.rs`; the tables are `@cupola/store` `Push` (`crates/wonder-store/src/push.rs`).

| File | What it is | Rust |
| --- | --- | --- |
| `src/index.ts` | The four routes (`layerRoutes`), the sending loop and the T3 subscription (`layerSending`), `layer` | `push.rs` `config`, `register`, `revoke`, `route`, `spawn` |
| `src/config.ts` | The push endpoint and the `config` answer, read from the environment on every call; UUID and base64url checks | `push.rs` `endpoint`, `config` |
| `src/preview.ts` | `PushPreview` and its sealing for one phone | `push.rs` `encrypt_preview` |
| `src/transport.ts` | The HTTP client seam: 15 seconds, no redirects | `push.rs` `client` |
| `src/delivery.ts` | What a delivery says, one attempt, the loop's turn, the account check | `push.rs` `delivery_preview`, `deliver_push`, `verify_account_registration`, `store_verified_registration`; store `push_preview` |
| `src/shell.ts`, `src/shellClient.ts` | Run and attention state of Cupola's chats from T3's thread shell | (new; replaces the chat journal triggers) |
| `src/external.ts`, `src/promptLog.ts` | Work outside Cupola: transitions, the prompt watch, the rollout index | `external_push.rs`; `desktop_activity.rs` `PromptLog`, `user_entry` |

The signed action check (`lib.rs` `SignedActionFields`, `action_body_sha256`, `verify_signed_action`)
is the relay module's `@cupola/module-relay/signedAction`, the host's one copy. A body with the
signed fields beside its own is read with rpc-core's `Decode.flattened` (`presence` does too).

## Where notifications come from

The Rust host made push intents with triggers on its chat journal. T3 owns chats, so
`shellClient.ts` holds one owner session on T3's server in this process (loopback, signed in as
T3's desktop app signs in) and subscribes to `orchestration.subscribeShell`. `shell.ts` compares
each sighting of a thread with the one before:

| T3 thread shell | Push kind | Source key (`external:` + ) | Words (as Rust's `push_preview`) |
| --- | --- | --- | --- |
| a run ends `completed`, no background work left | `completed` | `t3:<thread>:<run>:completed` | the chat's title; the reply, or "A reply finished." |
| a run ends `failed` | `attention` | `t3:<thread>:<run>:failed` | "<title> · Needs attention" |
| a blocking `command`, `file-read`, `file-change` or `permission` request | `attention` | `t3:<thread>:approval:<request>` | "<title> · Approval requested" |
| a blocking `user_input` or `mcp-elicitation` request | `attention` | `t3:<thread>:question:<request>` | "<title> · Question" |
| that request is gone before it was sent | withdrawn | the same key | |
| a run ends `interrupted`, `cancelled` or `rolled_back` | none | | the owner stopped it |

- The conversation id a phone gets is T3's thread id.
- The first sighting of a thread never notifies, so a restart does not replay what already
  happened. A snapshot after a reconnect is compared with what was seen before, so a run that
  ended while the connection was down still notifies.
- A reply notifies after the background work it started (`pendingBackgroundTasks`), and a run that
  only answered a progress line (`latestRunBackgroundWake`) does not notify: the rule
  `PromptWatch` applies to Claude Code sessions.
- A subagent's thread and a side chat never notify.

## Seams

`PushTransport` (the HTTP client) and `PushSources` (what `push_preview` read outside the push
tables: mute, the chat's title, the reply text, a computer takeover notice, the count of Mac
dialogs). `layer` uses `fetch` and the shell subscriber's directory unless a Layer provides its own.

## Known Rust quirks, kept

- The owner at the computer gets axum's 500 "Missing request extension … AuthenticatedDevice" from
  `registration`, `revoke` and `routes/{route}`: those handlers take a device.
- `registration` answers 503 for a missing endpoint before it looks at the request's fields.
- An unknown field in a signed body is a 422 that names it (`x: Unknown field`).
- A preview over 2400 bytes, or a key that is not 32 bytes, sends the notification with no preview.

## Not ported, and why

- **`poll_followed` and `spawn` of `external_push.rs`**: the loop that watches Claude Code and
  Codex sessions a chat follows. Its inputs are Rust's `followed_native_threads` (a chat table) and
  the live session records and Codex state readers of `desktop_activity.rs` and
  `codex_activity.rs`, which no module owns yet. Everything the loop calls is here and tested
  (`claudeTransition`, `codexTransition`, `PromptWatch`, `sightingOf`, `notifyClaude`,
  `notifyAnswered`, `notifyCodex`, `indexRolloutsIn`), and `pushPreview` words those intents as
  Rust does.
- **Notifications whose content was in chat tables**: `notify:` (an agent's own notification),
  `approval:`, `question:` and journal event intents are cancelled when their turn comes
  (`pushPreview` answers none). Nothing in this host creates them. T3's requests notify through the
  shell mapping, without the approve/deny buttons Rust put in the preview (`approval`, `question`
  fields): the shell carries a request's id and kind only.
- **Mute and follow levels**: T3 has no per-chat notification level; `PushSources.muted` is false.
- **`readThrough`** is set for Claude and Codex completions as in Rust, and left out for T3 runs
  (Cupola's event journal does not count T3's messages).
- **Reply text across a restart**: the store keeps an intent's `preview_body`, but has no call to
  read it, so the text for T3 completions is kept in memory (512 newest). A completion queued
  before a restart is sent as "A reply finished."
- **`process_start`** is none on every platform (Rust reads it on macOS), so PID reuse is not
  fenced on macOS.

## Tests

`test/push.test.ts` and `test/external.test.ts` are the Rust tests under their Rust names (9 of
`push.rs`'s 10; the presence test is in the presence module; all 12 of `external_push.rs`). The
store's own Rust tests are in `cupola/store/test/push.test.ts`. `shell.test.ts` and
`routes.test.ts` are not Rust tests and say so.

    pnpm --filter ./cupola/modules/push run test     # from clients/t3, with the pinned toolchain
