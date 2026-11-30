Owns the `wonder-sealed-v1` channel: X25519 hello/welcome, HKDF key schedule, ChaCha20-Poly1305 frames, renewal.
Port from the Rust sources in module.json (636 lines): the handshake and frame codec byte for byte, every refusal; RPC methods none, 1 HTTP routes.
Verify against `tests/oracle/sealed/` and the existing oracles in module.json with `bash clients/t3/check.sh`; see ../../../PORTING.md.

## The channel (`src/channel.ts`)

`crates/wonderd/src/rpc/sealed.rs`, one function per Rust function, on `node:crypto` only (X25519,
HKDF-SHA256, ChaCha20-Poly1305, SHA-256). The seven Rust tests are `test/channel.test.ts` under their
Rust names; `test/vectors.test.ts` replays every entry of `tests/oracle/crypto/sealed.json`.

### Known Rust quirks (ported as is)

- serde's derived struct reader also accepts a JSON array of the fields in declaration order, so
  `["wonder-sealed-v1","<key>"]` is a hello, `{"renew":["<id>"]}` an opening and `["<id>","<sig>"]` a
  renewal answer. The port accepts the same.
- `Welcome` is `deny_unknown_fields` but its `proof` (`HostProof`) is not: an unknown field in the
  welcome is refused, one inside `proof` is ignored (whatever its value holds).
- A refused frame leaves the opener usable at the same counter; the caller is the one that closes.

### Where the port differs from Rust

- `schedule`, `directions`, `nonce`, `transcriptHash`, `parseHello`, `parseWelcome`, `helloText` and
  `welcomeText` are exported (private or derived in Rust) for the tests and vectors.
- `directions(out, inn, counters)` and `Initiator.fromPrivateKey(bytes)` exist only for the vector
  tests (a counter near `u64::MAX`, a fixed client key). Production never calls them.
- `Initiator.finish` refuses a second call as `handshake`; Rust takes `self` by value.
- `parseOpening` and `parseRenewAnswer` refuse as `handshake`; Rust's caller gets `None`.
- JSON is read by `JSON.parse` plus a walk that keeps repeated keys, so the verdicts are serde_json's:
  repeated field, unknown field, wrong type, lone surrogate escape, byte order mark and text that is
  not UTF-8 are refused. Text with an unpaired surrogate (which a Rust `&str` cannot hold) is refused.
- The all-zero X25519 secret is refused by OpenSSL as by ring, and checked again in `channel`.
- Keys are `Uint8Array` and counters `bigint`: a key that is not 32 bytes or a counter outside `u64`
  is refused as `handshake` where Rust's types make it impossible.
