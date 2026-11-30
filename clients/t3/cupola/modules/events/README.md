# events

Owns the host event stream: cursors, the checkpoint, `events.subscribe` / `events.unsubscribe` over
Cupola RPC, and the `/api/v1/events` socket. Every reader replays the committed journal
(`@cupola/store` `Sync.SyncStore`); a wakeup only says "read again". Ported from the Rust sources in
`module.json`; see [PORTING.md](../../../PORTING.md). Verify with `bash clients/t3/check.sh`
(this module's tests and `tests/oracle/events/`).

| File | Rust source | What |
| --- | --- | --- |
| `src/bus.ts` | `lib.rs` `publish_event`, `event_envelope`, `AppState.events`; `rpc/server.rs` `event_frame_fits` | `eventBus` (one per host state), envelopes, the frame transforms |
| `src/journal.ts` | `sync.rs` `JournalWake` | The shared journal poll: 100 ms for a second after a change, then 500 ms; stops with its last reader |
| `src/socket.ts` | `sync.rs` `checkpoint`, `stream_events_with_keepalive`, `send_committed_events`, `send_resync`; `lib.rs` `events_socket` | `GET /api/v1/sync/checkpoint`, `GET /api/v1/events` |
| `src/upgrade.ts` | none (new with the TypeScript host) | The upgrade's progress event: `upgradeEvent`, `readUpgradeEvent`, `makeUpgradePublisher` |
| `src/subscriptions.ts` | `rpc/server.rs` `Session::subscribe`, `start`, `unsubscribe`, `stream`, `subscription_frame` | The RPC subscriptions, through rpc-core's `RpcMethods` |

## Publishing an event (for other modules)

    const bus = yield* Events.eventBus;            // needs HostState and Sync.SyncStore
    yield* bus.publish({ type: "host_status", data: { state: "ready" } }, { conversationId });

`publish` commits the event (its sequence comes from the journal) and then wakes every reader. A write
to a table the journal triggers watch (devices, say) needs no publish: the journal watcher sees the new
cursor within 100 to 500 ms. The bus belongs to the host state (a `WeakMap` on `HostState`), so a module
built in another Layer still gets the same one.

## The upgrade's progress (`host_upgrade`)

`src/upgrade.ts`: while Cupola's server moves the Rust host's chats on its first start
(`cupola/server/src/upgrade.ts`), it publishes an `activity` event with no conversation id:

    { "type": "activity",
      "data": { "category": "host_upgrade", "state": "moving", "detail": "{\"done\":3,\"total\":12}" } }

`state` is `moving`, `finished` (n of n) or `failed` (`detail` adds `message`, for the owner; the next
start continues). `done`/`total` count the chats the owner sees in a list. `moving` is coalesced: the
first, the last and at most one a second, never a repeat. A start with nothing to move publishes
nothing. Readers: `readUpgradeEvent` here; the phone's `EventBody` already decodes the fields
(`category`, `state`, `detail`). A reader that subscribes from the head sees the events after it
joined; an upgrade can finish before any device connects.

## Routes and methods

| Served | Where |
| --- | --- |
| `GET /api/v1/sync/checkpoint` (and `events.checkpoint`, routed to it by rpc-core) | `src/socket.ts` `checkpoint` |
| `GET /api/v1/events` | `src/socket.ts` |
| `events.subscribe`, `events.unsubscribe` | `src/subscriptions.ts`, registered with `RpcMethods` |
| `GET /api/v1/events/challenge` | rpc-core (`src/index.ts` `eventChallenge`), which already served it for `auth.challenge`; not moved, so rpc-core keeps working without this module |

## Differences from Rust

- **No compact view or thinking filter.** Rust's `compact_event` (screenshots left out for
  `x-wonder-history-view: compact`) and `hide_thinking_events` rewrote `computer_use_screenshot` events
  and reasoning `thread_item_upsert` activities. Nothing on this host publishes either (its producers are
  computer sessions, Mac dialogs and the upgrade progress; chats are T3's), so they were removed
  (W18-PURGE-DEAD) rather than kept as no-ops.
- **`occurredAt` has milliseconds**, not nanoseconds: JavaScript's clock. The format is otherwise the
  `time` crate's RFC 3339 (`Z`, trailing zeros of the fraction dropped).
- **Wakeups carry nothing.** Rust's `broadcast` carries the envelope and every reader ignores it; here it
  is a version counter (`Signal`), so a slow reader cannot lag.
- **Cursors above 2^53 − 1** (a `u64` on the wire) are passed to the store as an unsafe `number`. Every
  such cursor is past any head the store can hold, so the store answers it as Rust does
  (`replay_window_expired`), which is all the conversion must keep.
- **The event queue budget is rpc-core's.** A subscription's frames go through rpc-core's
  `Connection.notify`, which waits for a place in the outgoing queue but answers a large frame over the
  128 MiB queued budget with a `BUSY` frame; Rust's `EventQueue` waits for the budget instead. See
  "Rust tests" below.

## Known Rust quirks (ported as is)

- `events.ended`'s `detail` is `epochChanged` or `replayWindowExpired` when the stream ends itself, but
  `epoch_changed` / `replay_window_expired` when the store refuses the replay
  (`serde_json::to_value(reason)` of the snake_case enum).
- A plain `/api/v1/events` subscription is read as JSON with unknown fields ignored; an invalid or
  binary first message closes the socket with no answer.
- A revocation closes an owner's event socket whose subscription named that device id.

## Rust tests

Each translated test keeps its Rust name. Projection writes that Rust makes with
`bind_project_thread` (a chat bound to a Project) are a device row here: the chat tables are T3's, and
the device table is the Cupola table the journal triggers watch.

### `crates/wonderd/src/sync.rs` (17)

| Rust test | Where it went |
| --- | --- |
| `journal_wakeup_is_shared_and_retires_with_its_last_reader` | `test/journal.test.ts` (on the TestClock: exact poll counts) |
| `a_quiet_journal_is_polled_less_often_until_it_changes` | `test/journal.test.ts` (TestClock) |
| `checkpoint_requires_auth_and_reads_committed_head` | `test/socket.test.ts` (the contract validation is the key set) |
| `event_socket_answers_ping_and_keeps_streaming` | `test/socket.test.ts` |
| `event_socket_times_out_a_client_that_does_not_answer_its_probe` | `test/socket.test.ts` (`ws` with `autoPong: false` instead of reading raw TCP) |
| `event_socket_pongs_keep_an_idle_subscription_alive` | `test/socket.test.ts` |
| `event_socket_valid_acknowledgements_keep_the_subscription_alive` | `test/socket.test.ts` |
| `event_socket_invalid_acks_and_outbound_events_do_not_extend_the_deadline` | `test/socket.test.ts` |
| `event_socket_closes_when_its_session_expires` | `test/socket.test.ts` |
| `http_snapshot_uses_committed_cursor_without_waiting_for_runtime_history` | not applicable: the conversation snapshot (`GET /api/v1/conversations/{id}`) is chat, T3's in the fork |
| `event_socket_sends_thinking_text_only_at_the_thinking_level` | not applicable: nothing on this host publishes a reasoning upsert (chats are T3's); the filter and its test were removed (W18-PURGE-DEAD) |
| `websocket_reads_durable_order_despite_missing_and_reversed_wakeups` | `test/socket.test.ts` |
| `backlog_over_one_replay_batch_drains_on_an_idle_host` | `test/socket.test.ts` |
| `oversized_replay_resyncs_before_exceeding_the_phone_receive_limit` | `test/socket.test.ts` |
| `replay_budget_includes_array_framing` | `test/socket.test.ts` |
| `batching_client_gets_the_first_event_at_once_then_coalesced_frames` | `test/socket.test.ts` |
| `websocket_resyncs_future_empty_epoch_and_interior_gaps_without_partial_replay` | `test/socket.test.ts` (the JSON-schema validation of the resync envelope is not ported; its fields are asserted) |

### `crates/wonderd/src/rpc/tests.rs` (3 of rpc-core's table, owned here)

| Rust test | Where it went |
| --- | --- |
| `events_replay_from_a_cursor_then_follow_and_a_stale_epoch_ends` | `test/rpc.test.ts` |
| `batched_replay_coalesces_a_committed_burst_without_losing_sequences` | `test/rpc.test.ts` |
| `ended_subscriptions_free_their_places_for_a_fresh_one` | `test/rpc.test.ts` |

### `crates/wonderd/src/rpc/server.rs` (2 of rpc-core's table, owned here)

| Rust test | Where it went |
| --- | --- |
| `limits::an_event_batch_counts_the_sealing_tag_against_the_phones_bound` | `test/rpc.test.ts` (also: the bound is in UTF-8 bytes) |
| `queue_budget::event_frames_wait_for_the_queue_budget` | not translated: it tests the connection's outgoing queue (`EventQueue`), which is rpc-core's `Connection.notify` in the port, and that answers an over-budget frame with `BUSY` instead of waiting (see "Differences"). Fixing it is a change to rpc-core's `server.ts`, outside this unit |

`frames::a_subscription_frame_equals_the_typed_notification` is translated in rpc-core
(`test/protocol.test.ts`); `subscriptionFrame` here is `Protocol.notification` with the same params.

### `crates/wonder-store/src/sync.rs` (13)

Translated by PORT-STORE in `cupola/store/test/sync.test.ts`, all 13 under their Rust names.
