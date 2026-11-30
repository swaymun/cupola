# @cupola/api

Cupola's wire API with no host state, ported from `crates/wonder-api`: the pairing protocol and its
transcripts. It is the bottom of the Cupola package graph and depends on no other Cupola package:

    @cupola/api  <-  sealed  <-  rpc-core  <-  every other module (pairing, lan, relay, ...)  <-  server

`rpc-core` holds what the host keeps beside it: the pairing state behind its lock
(`rpc-core/src/pairingState.ts`) and the host key file (`rpc-core/src/hostKey.ts`). A module's own tests may
start a host with other modules' layers by relative path (`../../pairing/src/index.ts`), as rpc-core's do;
that is not a workspace dependency. Verify with `bash clients/t3/check.sh`.

| File | Rust source | What |
| --- | --- | --- |
| `src/transcript.ts` | `crates/wonder-api/src/pairing.rs` | The `wonder-session-v1` and `wonder-action-v1` transcripts. |
| `src/protocol.ts` | `crates/wonder-api/src/pairing_protocol.rs` | `PairingState`, `HostKey`, host proofs, the hashes, the wire forms. P-256 from `@noble/curves` (RFC 6979), SHA-256 and randomness from `node:crypto`. |

## Tests

- `pairing_protocol.rs` (27) and `pairing.rs` (2): `test/protocol.test.ts`, `test/transcript.test.ts`, same names.
- `test/vectors-*.test.ts`: every entry of `tests/oracle/crypto/{pairing,host-proof,actions}.json`.
- `test/port.test.ts`: not Rust tests; the JavaScript-versus-Rust traps (trim, base64, u64, lengths).
- `test/helpers.ts` (device keys, signing) and `test/vectors.ts` (the crypto vectors) are shared with the
  modules' tests, which import them by relative path.

The protocol's differences from Rust and its known Rust quirks are in [pairing's README](../modules/pairing/README.md).
