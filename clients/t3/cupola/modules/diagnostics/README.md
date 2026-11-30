# diagnostics

Content-free diagnostics batches from paired developer builds; never chat history.
Ported from `crates/wonderd/src/diagnostics.rs` (`ported: true`).

| What | Where |
| --- | --- |
| `POST /api/v1/diagnostics/batches` | `src/index.ts` (route, body limit `MAX_BATCH`) |
| Batch shape, `valid`, `persist`, `prune`, `ingest` | `src/diagnostics.ts` |
| The Rust tests, under their names | `test/diagnostics.test.ts` (6 of 6) |

Storage is the Rust host's: `<WONDER_DATA_DIR>/diagnostics/<sha256(device id)>-<batch id>.json`,
holding `{"batch":…,"device":…,"receivedAtMs":…}` with keys sorted and `f64`s written as serde
writes them, so a retry of a batch the Rust host stored compares equal.

## Known Rust quirks, kept

- The handler's own `body.len() > MAX_BATCH` check answers a bare 413, but the route's
  `DefaultBodyLimit` refuses first with axum's text 413; both are kept (`Http.bytes` in the route,
  the bare check in `ingest`, which the Rust test calls directly).
- Only a device session may send; the owner's loopback capability gets 403.

## Differences

- `persist` runs synchronously on the event loop (Rust: `spawn_blocking` under a global mutex);
  being synchronous it cannot interleave with another write, which is what the mutex was for.
