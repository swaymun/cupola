# rpc-core

Owns the Cupola RPC socket: the JSON envelope, `initialize`, authentication per transport, the method
allowlist and the error codes. Ported from the Rust sources in `module.json`; see
[PORTING.md](../../../PORTING.md). Verify with `bash clients/t3/check.sh` against `tests/oracle/rpc-core/`
and the existing oracles in `module.json`.

- `src/protocol.ts`: `crates/wonderd/src/rpc/mod.rs` (envelope, codes, method table, `route`) and
  `encode` / `notification` of `server.rs`.
- `src/serde.ts`: JSON text to a `Value` and back, as serde_json reads and writes it (a syntax
  error's text, line and column; exact integers; number and key order).
- `src/decode.ts`: a `Value` read into a typed request with Effect Schema (below).
- The rest of `src/` is the session core, below.

## Differences from Rust

- **Chat methods have no route.** `route` answers `projects.list`, `models.list`, `threads.*`,
  `queue.edit` and `approvals.*` with the 404 a missing route gives and does not read their params:
  T3 serves chats in the fork.
- **No schema generator.** `schema`, `schema_text`, `ResultShape` and the method summaries are not
  ported; `tests/contracts/rpc/wonder-rpc-v1.schema.json` stays written by Rust.
- `RouteCall.body` is the JSON text serde_json would write, not a `Value`.

## The session core (what every other module builds on)

The package graph runs one way: `@cupola/api` <- `sealed` <- `rpc-core` <- every other module. rpc-core
depends on no module; its tests start hosts with other modules' layers by relative path
(`../../pairing/src/index.ts`), which is not a workspace dependency.

| File | Rust source | What |
| --- | --- | --- |
| `src/kernel.ts` | `main.rs` (state set-up) | `Kernel.layer`: host state, pairing state, the route table, the protocol-method registry. `cupola/server` provides it under every module's `layer`. |
| `src/state.ts` | `main.rs`, `lib.rs` `AppState` | `HostConfig` (the `WONDER_*` variables), `HostState` (installation id, event epoch, revocations, sealed handshake places), and the seams `RelayRoute` and `HomeRoutes`. |
| `src/pairingState.ts` | `lib.rs` `HostPairingState`, `main.rs` | The pairing state behind its lock (`Pairing`), the comparison MAC of a pending enrollment, the host-proof limit, the restore at start. The protocol it holds is `@cupola/api`. |
| `src/hostKey.ts` | `lan.rs` `HOST_KEY_FILE`, `load_or_create_host_key`, `host_key` | The host key file, read by the sealed handshake, host proofs and pairing offers (its tests are lan's `test/hostKey.test.ts`). |
| `src/router.ts` | `lib.rs` `router`, `route_auth`, `require_loopback_capability` | `HostRouter`: `add(route)`, `handle(request)`. One request through the authentication middleware and its route; 404 and 405 as axum answers them. |
| `src/origins.ts` | `lib.rs` (`TrustedOrigin` …), `relay.rs` (`authority_host`, `refuses`) | Which origin a request may present, per route. Pure. |
| `src/http.ts` | axum 0.8.9 | `HostRequest` / `HostResponse`, the response builders, and axum's extractors with their own refusal texts (`jsonBody`, `bytes`, `webSocketUpgrade`, …). |
| `src/server.ts` | `rpc/server.rs` | The connection loop (`serve`), the sealed handshake and renewal, `dispatch` and `dispatch_http`, the limits. |
| `src/listener.ts` | `main.rs` (`axum::serve`) | The loopback listener on `WONDER_LISTEN_ADDR`: Effect's Node HTTP server for requests, `ws` for the socket handshakes. |
| `src/testing.ts` | `test_support::fixture` | `makeTestHost`: a throwaway host for module tests. |

A module adds its routes in its own `layer`:

    export const layer = Layer.effectDiscard(Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      yield* router.add({ method: "GET", path: "/api/v1/devices/{device_id}", handler: (context) => … });
    }));

- The handler gets `context.request`, `context.params` (see `Router.pathParam`) and `context.authority`
  (`localOwner`, `owner`, `device`, `matchedOrigin`: the request extensions of the Rust middleware). It
  answers with `Http.json` (a struct: keys in the order given), `Http.jsonValue` (`json!`: keys
  sorted), `Http.text` or `Http.status`.
- A routed RPC method needs nothing more: `Protocol.route` already maps it to its route.
- A protocol method of another group (`events.subscribe`) registers with
  `Server.RpcMethods.register(name, handler)`; until then it answers 404 "Not found.".
- `RelayRoute` and `HomeRoutes` default to "none" (`Kernel.layer`); the server and a test host
  (`makeTestHost({ seams })`) pass the `relay` and `lan` modules' own.
- `Listener.listen(address, { createServer })` serves the same table on another server: the home
  network route passes its TLS server.

### No interim routes

Every route the session-core scenarios call is added by its owning module: `GET /api/v1/sync/checkpoint`
by `events`, `GET /api/v1/voice/dictionary` by `voice`, `POST /api/v1/devices/{device_id}/revoke` by
`devices`. The router has no stand-in routes: two modules adding the same method and path is a
`RouteConflict` at start.

### Where the session core differs from Rust

- **Two listeners in one process.** Cupola's routes listen on `WONDER_LISTEN_ADDR`; T3's server
  keeps its own loopback port. Without `WONDER_LOOPBACK_CAPABILITY` only T3's server starts.
- **Bodies are buffered before the route's limit is applied**, up to 16 MiB (axum stops reading at the
  route's limit). The answer is the same 413.
- **Revocations are an unbounded broadcast.** Rust's has 64 places and a device connection that lagged
  ends itself; here no connection can miss its own revocation.
- **Up to 16 messages are read ahead of the connection loop**, then the socket is paused. Rust reads one
  frame when its reply has a place. The reply places (256), in-flight calls (32) and queued reply
  bytes (128 MiB) are the same.
- **Closing.** The host sends a close frame and `ws` ends the connection when the peer answers (or after
  its own timeout); Rust drops the connection after the writer's one-second grace. A frame over the cap
  is closed by `ws` with 1009; tungstenite fails the read and the host drops the socket.
- **Not in the middleware yet:** `update_admission::guard_new_work` and the send-readiness check. Both
  guard chat and computer-session routes this host does not serve yet; their units add them.
- **`http.request` compresses nothing:** compression is for stored chat history, which T3 serves.
- **The relay refusal and the home routes** follow the `relay` and `lan` modules' seams
  (`@cupola/module-relay` `layerRelayRoute`, `@cupola/module-lan` `layerHomeRoutes`), which
  `cupola/server` passes to `Kernel.layerWith`. `Kernel.layer` alone keeps both off.
- **A stored `host-installation-id`** must be a hyphenated or plain 32-digit UUID; Rust's parser also
  reads the braced and URN forms, which the host never writes.
- **`serverInfo`** stays `wonderd` `0.1.0` with API `v1`: clients read it, and the oracle records it.
- The recorder hooks of the `oracle-record` cargo feature are not ported; a replay observes from the client.

### Known Rust quirks (ported as is)

- A request with the wrong loopback capability is treated as having none: it goes on to the origin
  check and is refused as `origin rejected`, not as a bad credential.
- `/api/v1/pairing/offers` and `/api/v1/pairing/pending` are matched by prefix before authentication,
  so any path starting with them answers a device 403 "Confirm device connections on your computer."
- A device calling an owner-only method gets whatever the route's own check says: `voice.dictionary`
  answers a device (the table calls it owner-only; the route asks only for a signed-in caller).
- `initialize` twice answers `-32091`; a failed `initialize` leaves the connection uninitialized.
- A client notification (no `id`) is dropped without an answer, even for an unknown method.

## Typed reading is Effect Schema (W18-SERDE-2, 2026-11-22)

Every body, frame and RPC param is parsed to a `Value` (`serde.ts`) and then decoded with a schema
(`decode.ts`). Modules declare `Schema.Struct`, `Schema.String`, `Schema.Array`, `Schema.Literals`
and `Schema.Union` directly, with a few shapes from `Decode` that JSON from a phone needs:

| `Decode` | What |
| --- | --- |
| `U16`, `U32`, `U64`, `I64`, `F64`, `Value` | A whole number by width (`U64` and `I64` exact, as `bigint`), any number, any JSON. |
| `option(schema)` | A field that may be absent or `null`; both read as `undefined`. |
| `nullable(schema)` | Absent is `undefined` (leave as is), `null` is `null` (clear). |
| `withDefault(schema, () => value)` | A value for an absent field; `null` is not absent. |
| `strict(fields)` | A struct that refuses a key it does not know (`deny_unknown_fields`); `Schema.Struct` drops it. |
| `flattened(own, flat)` | A strict struct with a second group of fields beside its own (a signed action's), read apart as `flat`. |
| `map(schema, f)` | What `schema` reads, then `f` over it. |
| `fromSlice`, `fromStr`, `fromValue` | Read bytes, text or a `Value`: a `Result` with a `SerdeError` (`category` and one-line `message`). |

What a client sees, and what did not change:

- **Status, error codes and field names are the Rust host's.** Text that is not JSON is a 400
  (`Failed to parse the request body as JSON: ...`, `-32700 Not JSON: ...`) with serde_json's own
  text, line and column; a value of the wrong shape is a 422 (`Failed to deserialize the JSON body
  into the target type: ...`) or `-32602 Invalid params: ...`.
- **A wrong shape is refused in the schema's words**, with the path to the value and none of the
  values sent (serde echoed them): `offerId: Missing field`, `clientInfo.extra: Unknown field`, `actions[0].x: Expected
  number`, `allowed: Expected boolean`, `label: Field given twice`. No line or column. The Rust
  host's serde texts (``missing field `offerId` at line 1 column 2``) are gone: the lead decided
  2026-11-22 that they are not owed (Rust host retired, pre-launch), after a grep showed that
  neither the phone nor Cupola for Chrome matches on them (they match on the status and the code).
- **The first problem is the schema's first, not the text's.** Text is checked as JSON before its
  shape, so a body that is both cut short and of the wrong shape is a 400 where serde could answer 422.

Where a schema reads or refuses differently from serde's derived `Deserialize` (no client sends
these; `test/serde.test.ts` lists the recorded cases of each):

- A struct is read from an object only. serde also read it from an array of its fields in order
  (`[1,{"name":"t"}]` for `InitializeParams`, `["n",1,"s"]` for a signed action): now refused.
- A unit variant is read from its string only, not from `{"home":null}`.
- A whole number written as a float (`1.0`, `1e2`, `-0`) is read as that number; serde refused it
  for an integer field.
- A key given twice in the text of a typed body is refused wherever it is (`x: Field given twice`,
  422); serde refused it for a field the struct knows and ignored it elsewhere. RPC params are a
  `Value` first, as in Rust: the last value wins.

### Recorded serde_json cases

`test/serde-json.cases.jsonl` is the output of real serde_json for 419 inputs: per line the type, the
input, the error of `serde_json::from_str::<T>` (`str`) and of `serde_json::from_value::<T>` (`value`),
`null` where it reads. It was printed by a scratch crate outside the repository with the params
structs copied from `rpc/mod.rs` and the host's own versions and features (serde 1.0.229, serde_json
1.0.151 with `float_roundtrip` and `raw_value`). The Rust host is retired, so the file is fixed.
`test/serde.test.ts` holds the reader to the 154 `Value` cases exactly (text, line, column) and the
schemas to reading and refusing the 265 typed cases as serde did, apart from the listed differences.

`test/axum.answers.json` (the Rust router's answers to raw requests) had ten answers re-made from
this host: seven 422s and two 400s keep their status with the schema's words, and
`PUT /api/v1/host/name` with the body `[null]` is now a 422 (array form, above).

## Rust tests

Translated tests keep their Rust name. `integration: pending` marks a test that needs the host
harness (a served socket, the router, a paired device); it is translated later in `test/host.test.ts`.

### `crates/wonderd/src/rpc/tests.rs` (30)

| Rust test | Where it went |
| --- | --- |
| `schema_matches_the_checked_in_file` | not applicable: tests the JSON-schema generator, which is not ported |
| `every_method_routes_to_its_declared_route_with_params_the_schema_accepts` | translated in `test/protocol.test.ts` (each routed method against its declared route; chat methods must be the 404; the schema check of the examples is not applicable) |
| `the_guide_has_a_row_for_every_method` | translated in `test/protocol.test.ts` |
| `ids_stay_one_path_segment_and_queries_are_encoded` | translated in `test/protocol.test.ts` (the `threads.list` query is a chat method's; `providers.list` stands in) |
| `the_sender_comes_from_the_session_never_from_params` | translated in `test/protocol.test.ts` (`sender`; the bodies of `threads.send` / `threads.create` are chat's) |
| `route_refusals_keep_their_status_and_the_daemons_words` | translated in `test/protocol.test.ts` |
| `the_local_owner_negotiates_then_calls_the_existing_routes` | translated in `test/host.test.ts` (left out: its `projects.list`, `threads.*` and `approvals.resolve` calls, which are chat's) |
| `malformed_frames_get_json_rpc_errors_and_the_connection_survives` | translated in `test/host.test.ts` |
| `a_send_is_idempotent_per_key_and_conflicts_on_a_different_body` | not applicable: chat threads (`threads.send`), T3's in the fork |
| `the_owner_starts_a_thread_and_reads_and_edits_its_queue` | not applicable: chat threads and queue (`threads.create`, `threads.queue`, `queue.edit`), T3's in the fork |
| `events_replay_from_a_cursor_then_follow_and_a_stale_epoch_ends` | not applicable: `events.subscribe` / `events.unsubscribe`, owned by `events` |
| `batched_replay_coalesces_a_committed_burst_without_losing_sequences` | not applicable: event batches, owned by `events` |
| `ended_subscriptions_free_their_places_for_a_fresh_one` | not applicable: subscriptions, owned by `events` |
| `a_paired_device_proves_its_session_and_keeps_todays_limits` | translated in `test/host.test.ts` (left out: `host.providers` and `devices.revoke`, whose routes are not ported yet) |
| `a_socket_over_a_secondary_route_without_origin_gets_that_routes_challenge` | translated in `test/host.test.ts` |
| `revocation_closes_the_socket_of_a_device_that_stopped_reading` | translated in `test/host.test.ts` |
| `the_relay_edge_sees_only_ciphertext_while_the_device_contract_holds_sealed` | not applicable: the sealed channel through a relay edge, owned by `sealed` |
| `a_sealed_phone_makes_its_http_calls_inside_the_channel` | not applicable: `http.request`, owned by `http-bridge` |
| `sealed_http_paths_match_the_phones_table` | translated in `test/protocol.test.ts` |
| `the_owner_allows_the_relay_before_a_grant_can_start_it` | translated in `../relay/test/routes.test.ts` (`relay.status` / `relay.set` / `relay.enable` are `relay`'s) |
| `a_tampered_frame_closes_the_sealed_socket` | not applicable: sealed frames, owned by `sealed` |
| `sealed_handshakes_in_progress_are_capped` | not applicable: the sealed handshake cap, owned by `sealed` |
| `one_source_cannot_take_every_sealed_handshake_place` | not applicable: the sealed handshake cap per source, owned by `sealed` |
| `a_frame_promising_more_than_a_connection_carries_ends_it_at_the_header` | translated in `test/host.test.ts` (both sockets; the sealed one is dialed on the primary route, the relay address being `relay`'s) |
| `rpc_over_the_relay_address_is_sealed_or_refused` | translated in `test/host.test.ts` (the sealed half, on the primary route; left out: plaintext RPC refused on the relay address, which needs the relay tunnel on) |
| `an_expired_session_renews_over_the_relay_only_with_the_paired_key` | not applicable: session renewal inside the sealed channel, owned by `sealed` |
| `pairing_keeps_the_phone_comparison_out_of_rpc_events_logs_and_files` | not applicable: pairing offers, pending enrollments and confirmation, owned by `pairing` |
| `arbitrary_frames_and_ids_cannot_panic_the_reader_or_escape_their_segment` | translated in `test/protocol.test.ts` |
| `the_cupola_extension_pairs_and_opens_a_sealed_session_on_loopback` | not applicable: the extension's pairing and sealed session, owned by `pairing` and `sealed` |
| `the_cupola_extension_opens_a_sealed_session_over_the_relay` | not applicable: the extension's sealed session over the relay, owned by `sealed` |

### `crates/wonderd/src/rpc/server.rs` (10)

| Rust test | Where it went |
| --- | --- |
| `frames::a_subscription_frame_equals_the_typed_notification` | translated in `test/protocol.test.ts` (`notification` against the text Rust writes; `subscription_frame` is `events`') |
| `limits::a_reply_fills_the_phones_frame_and_one_byte_more_is_refused_inside_it` | translated in `test/limits.test.ts` |
| `limits::an_event_batch_counts_the_sealing_tag_against_the_phones_bound` | not applicable: `event_frame_fits`, owned by `events` |
| `limits::a_full_size_attachment_fits_and_a_larger_body_is_a_413_not_an_internal_error` | not applicable: `dispatch_http`, owned by `http-bridge` |
| `limits::compressed_history_still_fits_and_reports_its_size` | not applicable: `dispatch_http` compression, owned by `http-bridge` |
| `limits::open_families_reach_the_route_only_when_the_call_asks` | not applicable: `dispatch_http` and chat rows, owned by `http-bridge` |
| `limits::a_routed_call_over_the_body_budget_is_a_413` | translated in `test/limits.test.ts` |
| `queue_budget::answers_a_peer_has_not_read_stop_at_the_queue_budget` | translated in `test/limits.test.ts` (over a real connection at the real 128 MiB budget; the Rust test drives `reply` with a 4 MiB one) |
| `queue_budget::event_frames_wait_for_the_queue_budget` | not applicable: the event queue (`EventQueue`), owned by `events` |
| `authority_tests::owner_challenges_explain_that_this_computer_is_already_signed_in` | translated in `test/host.test.ts` |

`test/protocol.test.ts` and `test/serde.test.ts` also hold checks no Rust test has (the `encode` text,
`read_frame`'s three answers, the routed bodies, the reader's and the schemas' refusals); they are named in plain
words, not as Rust tests.
