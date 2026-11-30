# http-bridge

Owns `http.request`: a paired device's own HTTP API calls carried inside the sealed channel, with its
path allow-list. See [PORTING.md](../../../PORTING.md); verify with `bash clients/t3/check.sh`
(this module's tests and `tests/oracle/http-bridge/`).

## Where the code is

The bridge was ported with the session core, because it is part of the connection loop: it runs a
request through the host's router with the connection's own credentials, inside the connection's
in-flight and queue limits. It lives in rpc-core, and this module's `layer` adds nothing.

| Rust | TypeScript |
| --- | --- |
| `rpc/server.rs` `dispatch_http` (and the `http.request` arm of `Session::handle`) | `rpc-core/src/server.ts` `dispatchHttp`, `withoutNulls`, the `http.request` branch of `handle` |
| `rpc/mod.rs` `HttpRequestParams` | `rpc-core/src/protocol.ts` `HttpRequestParams` |
| `rpc/mod.rs` `sealed_http_path` | `rpc-core/src/protocol.ts` `sealedHttpPath` |
| `rpc/server.rs` `http_too_large`, `MAX_RESULT_BYTES` | `rpc-core/src/server.ts` `httpTooLarge`, `MAX_RESULT_BYTES` |

This module holds the bridge's tests (`test/bridge.test.ts`), which run against that code.

## T3's assets (Cupola's own, not ported)

`src/assets.ts` serves `GET /api/v1/t3/assets/{token}/{file}`: a paired device's fetch of the bytes
behind a URL from T3's `assets.createUrl` (html_render pages, pictures, downloads), forwarded to T3's
own `/api/assets/{token}/{file}` on loopback. The contract is RPC.md, "HTTP through `http.request`",
**Assets**. In short:

- T3's signed token is the only credential; the host sends T3 the path and query and nothing else.
- Only a sealed call reaches it (`request.sealedCall`); plain HTTP stays 404.
- A 200 whose body does not match its `Content-Type` (`src/mime.ts`: leading-byte signatures, text
  must be UTF-8 text, generic types match anything) becomes a 422 `asset_type_mismatch` with none of
  the bytes. A matching body carries `x-cupola-sha256`, which rpc-core's `dispatchHttp` answers as
  `sha256` (one added line; no Rust route sets the header, so Rust-era answers are unchanged).
- Served wherever the t3-socket module is, uploads too (the default; `CUPOLA_T3_SOCKET=0` turns both off). `layerOver(origin)` takes a
  scripted T3 (`test/assets.test.ts`); `test/assets.live.test.ts` runs Cupola's own server with T3's
  real signer: allowed, tampered and wrong-type fetches, and the plain-HTTP refusal.

## T3's attachment uploads (Cupola's own, not ported)

`src/uploads.ts` serves `POST /api/v1/t3/attachments/upload/{token}`: a paired device's upload to the
signed link from T3's `attachments.createUploadUrl`, sent in chunks of at most 128 KiB which the host
stages and posts to T3's own `/api/attachments/upload/{token}` whole. The contract is RPC.md, "HTTP
through `http.request`", **Uploads**. In short:

- `http.request` gained `upload: {offset, totalBytes, sha256, contentType}` (rpc-core
  `protocol.ts` `HttpUploadParams`, read apart from the Rust host's `HttpRequestParams` by
  `parseHttpRequest`, so every other params error keeps the Rust host's text); with it `body` is the
  chunk in base64. `dispatchHttp` hands the
  route the chunk and `x-cupola-upload-*` headers (`rpc-core/src/uploadHeaders.ts`) and answers the
  route's `x-cupola-upload-staged` as `staged`. No Rust route read or set these, so Rust-era
  answers are unchanged; a host without `CUPOLA_T3_SOCKET=1` answers the path 404 as before.
- T3's signed token is the only credential; T3 gets the path, the query, `Content-Type` and the bytes.
- Only a sealed call by a paired device reaches it; plain HTTP stays 404. Staged bytes are per device
  and link, in memory: at most 4 uploads a device, 50 MiB each, dropped after the post, after 10
  minutes without a chunk, and when the device is revoked.
- Before T3 sees a byte: the whole file's SHA-256 (`422 upload_integrity`), and for a type that
  promises a format (`Mime.promisesFormat`: a picture, sound, movie, or a type `mime.ts` has a
  signature for) the body is that format (`415 upload_type_mismatch`). Other types are files of any
  content, as T3 takes them.
- `test/uploads.test.ts` replays the contract's vector (`tests/fixtures/t3-socket/http.json`,
  `upload`) and covers size, type, who may call, the per-device limit and revocation, over a
  scripted T3. The real T3 (its signer and store) is exercised by the extension's
  `clients/chrome/tests/browser/attach-assets.spec.ts`.

## Differences from Rust

- **Nothing is compressed** (`responseCompression: "deflate-raw"` is accepted and ignored):
  compression applies only to stored chat history, which T3 serves in the fork (rpc-core README).

## Not ported yet: `ported` stays false

Every `tests/oracle/http-bridge/` scenario must replay identically before this group is declared
ported (`oracle-replay --gate`). `relay-phone` does (71 of 71, since `relay` was ported); one record
of `requests` does not, for a reason outside this group:

- `requests`: 52 of 53 records replay. `http.request GET /api/v1/projects` answers 200 with the
  Projects list in Rust; nothing serves `/api/v1/projects` here (404), because Projects are T3's in the
  fork and how the phone's Projects list maps onto T3 is not decided. This group flips once a module
  serves that route (or the owner accepts it as a known difference).

## Rust tests

### `crates/wonderd/src/rpc/tests.rs` (2 of rpc-core's table, owned here)

| Rust test | Where it went |
| --- | --- |
| `a_sealed_phone_makes_its_http_calls_inside_the_channel` | `test/bridge.test.ts`, on the primary route (the relay edge is `relay`'s, so the refresh challenge names the primary origin), with the `relay` module's routes as in the Rust fixture (`POST /api/v1/relay/enable` answers 401 "signed action fields are required") |
| `sealed_http_paths_match_the_phones_table` | translated in rpc-core (`test/protocol.test.ts`) |

### `crates/wonderd/src/rpc/server.rs` (3 of rpc-core's table, owned here)

| Rust test | Where it went |
| --- | --- |
| `limits::a_full_size_attachment_fits_and_a_larger_body_is_a_413_not_an_internal_error` | `test/bridge.test.ts` |
| `limits::open_families_reach_the_route_only_when_the_call_asks` | `test/bridge.test.ts` |
| `limits::compressed_history_still_fits_and_reports_its_size` | not applicable: the bridge compresses nothing (above) |

The Rust tests call `dispatch_http` with a bare router; here the routes are added beside the session
core, so the phone is a paired device whose session the authentication middleware accepts.
