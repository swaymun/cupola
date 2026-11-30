# pairing

Owns pairing offers, codes and claims, pending enrollments, device sessions and their renewal. Ported
(`module.json` `ported: true`); see [PORTING.md](../../../PORTING.md). Verify with
`bash clients/t3/check.sh` against `tests/oracle/pairing/` and `tests/oracle/crypto/`.

| File | Rust source | What |
| --- | --- | --- |
| `../../api/src/transcript.ts` (`@cupola/api/transcript`) | `crates/wonder-api/src/pairing.rs` | The `wonder-session-v1` and `wonder-action-v1` transcripts. |
| `../../api/src/protocol.ts` (`@cupola/api/protocol`) | `crates/wonder-api/src/pairing_protocol.rs` | `PairingState`, `HostKey`, host proofs, the hashes, the wire forms. P-256 from `@noble/curves` (RFC 6979), SHA-256 and randomness from `node:crypto`. |
| `../rpc-core/src/pairingState.ts` (`@cupola/module-rpc-core/pairingState`) | `crates/wonderd/src/lib.rs` `HostPairingState`, `main.rs` | The state behind its lock (`Pairing`), the comparison MAC of a pending enrollment, the host-proof limit, the restore at start. |
| `src/index.ts` | `crates/wonderd/src/lib.rs` handlers | The ten routes from Rust, and `POST /api/v1/pairing/local` and `/local/allow`. The five RPC methods reach the ten through `rpc-core`. |
| `src/localApproval.ts` | none (Cupola-only) | `POST /api/v1/pairing/local` with Cupola.app's "Allow" alert (`WONDER_LOCAL_APPROVAL_BIN`). |
| `src/localCode.ts` | none (Cupola-only) | `POST /api/v1/pairing/local` everywhere else: one request with a short single-use code that `cupola allow <code>` approves (`POST /api/v1/pairing/local/allow`, owner only). Rules and wire: docs/protocol/RPC.md, "Connecting a browser in one step". Tests: `test/localCode.test.ts`. |

## Rust tests

- `pairing_protocol.rs` (27) and `pairing.rs` (2): `cupola/api/test/protocol.test.ts`, `cupola/api/test/transcript.test.ts`, same names.
- `enrollment_tests.rs` (7) and the pairing tests of `lib.rs` `mod tests`: `test/enrollment.test.ts`,
  `test/routes.test.ts`. Cases that need device rename, revoke or forget are in `devices` (`test/actions.test.ts`).
- `cupola/api/test/vectors-*.test.ts`: every entry of `tests/oracle/crypto/{pairing,host-proof,actions}.json`.
- `cupola/api/test/port.test.ts`: not Rust tests; the JavaScript-versus-Rust traps (trim, base64, u64, lengths).

## Where the port differs from Rust

- **Numbers.** Every `u64` is a `bigint` with the saturating arithmetic written out.
- **Map order.** Rust's `HashMap` order is arbitrary; here it is insertion order: a typed code claims the
  oldest matching offer, and pending enrollments list oldest first. The challenge eviction sort is Rust's.
- **Base64url is strict** (alphabet, no padding, canonical), as `URL_SAFE_NO_PAD`; Node's decoder is not.
- **`trim` and upper-casing** follow Rust (Unicode `White_Space`; ASCII-only upper-casing).
- **Signatures** are verified without requiring low S and made without normalizing, as the `p256` crate
  does; the vectors fail either way otherwise.
- **Constant time.** `timingSafeEqual` on equal lengths (unequal lengths are simply unequal) for the
  offer secret hash, the CSRF hash, the host key pin and the verification MAC.
- **A stored CSRF hash** of the wrong length stops the host at start, as in Rust; a stored key that is
  not a JWK does too.
- **`HostKey`** keeps its scalar in a private field and prints only its pin.
- **`PairingState.sizes`, `markChallengeConsumedForTest`, `hasDeviceForTest`** exist for the tests.

## Known Rust quirks (ported as is)

- An offer's `humanCode` is returned in mixed case and matched upper-cased; two live offers can share one.
- `verify_fresh_challenge` does not look at the device's session expiry.
- Confirming with a body that is not JSON answers 400 with no body; with no `code`, 400 with the CLI's words.
- A claim's `model` that is not short and plain is dropped, never refused.
