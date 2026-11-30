# voice

Owns voice: T3's voice input (dictation into T3's composer) for a paired browser, through `src/t3Voice.ts`; and the phone's voice mode: the owner's OpenAI key stays on this computer (`secrets-store`); a paired phone gets a
short-lived OpenAI Realtime client secret per voice session. Ported from `crates/wonderd/src/voice.rs`;
the tables are `@cupola/store`'s `Voice.VoiceStore` (PORT-STORE). See [PORTING.md](../../../PORTING.md).

| File | Rust source | What |
| --- | --- | --- |
| `src/voice.ts` | `voice.rs` constants, `Voice`, `valid_model`, `plausible_key`, `transcription_prompt`, `clean_word`, `session_request`, `valid_panel_id`, `day_start_ms`, `billed_seconds`, `Today`, `Refusal`, `check_mint`, `usage_cost`, `plain_id` | The pure parts and the `Voice` state (key store, model, the two locks, recent mints). |
| `src/index.ts` | `voice.rs` handlers, `lib.rs` `router` (voice rows) | The 15 routes, `makeHandlers`, `layer` (live), `layerWith(voice)` (tests). |
| `src/t3Voice.ts` | (Cupola's own) | T3's voice input for a paired device: `/api/v1/t3/voice/<rest>` is T3's `/api/voice/<rest>`, called with a T3 session the host holds for the device; a recording arrives in chunks and goes to T3 whole. Used by Cupola for Chrome's composer (`clients/chrome/extension/src/worker/host/t3Voice.ts`). |
| `src/log.ts` | `logging.rs` `JsonlLogger::record`, `redact` | The owner-visible JSONL log, `<data>/logs/wonderd.jsonl`, for voice's events. Moves to `diagnostics` when that group is ported. |

Routes (all need the owner: the loopback capability or a paired device's session): `GET /api/v1/voice`,
`GET /api/v1/voice/credits`, `PUT`/`DELETE /api/v1/voice/openai-key`, `POST /api/v1/voice/sessions`,
`GET`/`PUT /api/v1/voice/settings`, `GET`/`PUT /api/v1/voice/dictionary`, `DELETE /api/v1/voice/panels/{panel}`,
`POST /api/v1/voice/panels/{panel}/usage`, `POST /api/v1/voice/panels/{panel}/transcript`,
`GET`/`DELETE /api/v1/voice/transcripts`, `GET /api/v1/voice/transcripts/{panel}`. The RPC methods
`voice.status`, `voice.setKey`, `voice.removeKey`, `voice.dictionary`, `voice.updateDictionary` reach them
through `rpc-core`'s `Protocol.route`.

## Rust tests

`crates/wonderd/src/voice.rs` `mod tests` (13), each under its Rust name:

| Rust test | Where it went |
| --- | --- |
| `dictionary_becomes_transcription_prompt` | `test/voice.test.ts` |
| `voice_routes_require_an_owner` | `test/voice.test.ts` |
| `saved_key_mints_ephemeral_secrets_without_leaking` | `test/voice.test.ts` |
| `rejected_keys_are_not_stored_or_echoed` | `test/voice.test.ts` |
| `mints_need_an_open_panel_within_its_limit` | `test/voice.test.ts` |
| `mints_are_rate_limited_per_device` | `test/voice.test.ts` |
| `daily_budget_refuses_mints_with_a_reason` | `test/voice.test.ts` |
| `unreported_panels_count_their_open_time` | `test/voice.test.ts` |
| `voice_settings_round_trip_with_bounds` | `test/voice.test.ts` |
| `transcripts_are_kept_linked_and_deleted` | `test/voice.test.ts` |
| `voice_fixture_matches_the_schema` | `test/voice.test.ts` |
| `key_and_model_shapes` | `test/voice.test.ts` |
| `file_key_store_is_private_to_this_user` | `secrets-store/test/items.test.ts` (the key store is that module's) |

`crates/wonder-store/src/voice.rs` `mod tests` (4) were ported with the tables, in
`cupola/store/test/voice.test.ts`.

OpenAI in the tests is a loopback stand-in (`mockOpenAi`), as in Rust; no real model call is made.
`test/contract.ts` is host-status's `validate_http_contract` with `maximum` and `maxItems` added, which
the voice definitions of `packages/protocol/schemas/wonder-http-v1.json` use.

## Differences from Rust

- **HTTP to OpenAI** goes through `effect/http`'s fetch client: redirects are not followed (reqwest
  `Policy::none`); the 15 s (credits: 8 s) timeout covers the whole exchange, body included, as
  reqwest's does.
- **The mint window** uses the host clock in milliseconds (`Clock`), where Rust used the monotonic
  `Instant`: a wall-clock jump shortens or lengthens the current 10-minute window once.
- **Today** starts at local midnight through Effect's `DateTime` (the system zone); where midnight does not
  exist (a DST change at 00:00) Effect picks the next valid time, chrono fell back to the UTC day.
- **Transcript `atMs`** above 2^53 − 1 is refused by the store (`StoredI64`) and answers 503; Rust stored
  any `i64`.
- **Windows**: the key is kept in Credential Manager (`secrets-store`); the Rust host refused to store it.
- **Log timestamps** are RFC 3339 with milliseconds; Rust's `time` crate wrote nanoseconds.

## Known Rust quirks (ported as is)

- `POST /api/v1/voice/sessions` reads its body as bytes: any content type is accepted, and any body that
  is not a valid `{"panelId"}` answers 409 "Update Cupola on this phone to use voice.", not 4xx from the
  extractor.
- `voice.dictionary` is listed owner-only in the RPC table, but the route asks only for the owner
  authority, so a paired device reads it (recorded in `tests/oracle/voice`).
- The credits reading is cached process-wide (not per data folder) for 10 minutes under a digest of the key.
