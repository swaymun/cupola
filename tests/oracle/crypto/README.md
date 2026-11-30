# Crypto oracle: byte-exact vectors from the Rust host

These files are what the Rust host (`crates/wonderd`, `crates/wonder-api`)
produced and accepted for pairing, the sealed channel, host proofs and signed
actions. Cupola's TypeScript host must reproduce every byte and every refusal.
`crates/wonderd/tests/crypto_oracle.rs` generated them from fixed inputs. That
host is retired, so the files are fixed golden vectors: they cannot be
generated again, and only a lead unit edits one.

| File | Covers |
| --- | --- |
| `sealed.json` | `wonder-sealed-v1`: X25519 keys and shared secret, the transcript hash, the HKDF-SHA256 key schedule, hello and welcome, ChaCha20-Poly1305 frames in both directions (including the renewal exchange and a multi-block frame), nonces and frames at large counters, and every refused hello, welcome and frame |
| `host-proof.json` | The host key (a P-256 key from a 32-byte secret), its SPKI and pin, `wonder-host-proof-v1` proofs, and what `verify_host_proof` returns for every refused origin, nonce, key, pin and signature |
| `pairing.json` | Device keys, `wonder-session-v1` transcripts with signatures and verification codes, the pairing link and claim/code bodies, session expiration options, and production `PairingState` scenarios (claim, approve, sign in, sessions, CSRF, renewal, revocation) with every refusal |
| `actions.json` | `wonder-action-v1` transcripts for every signed action route (approval, secret, device, relay, workspace, push, Live Activity), canonical bodies and their SHA-256, signatures, the CSRF binding, refusals, and the `issuedAtMs` window |
| `known-differences.json` | Client-side vectors that `clients/chrome/link` does not match, with the exact failure and the reason |
| `check-link.ts` | Runs every client-side vector against `clients/chrome/link` |

## Check

```sh
# The TypeScript client against every client-side vector.
(cd clients/chrome && bun install --frozen-lockfile)
bun tests/oracle/crypto/check-link.ts
```

The host reads the same files in its own tests (`clients/t3/cupola/api`, `clients/t3/cupola/modules`), which
`bash clients/t3/check.sh` runs. A change that alters the wire fails those until a lead unit
edits the vectors and the clients are checked again.

## Format

Every file is pretty-printed JSON with a `header` that names the format
(`cupola-crypto-oracle-v1`), the generator, the sources it follows and the seed
rule. Encodings:

- `…Hex`: lower-case hex.
- Keys, nonces, frames and signatures: unpadded base64url, as the wire uses.
  Signatures are raw `r || s`, 64 bytes.
- Wire messages (`hello`, `welcome`, frame `plaintext`): the exact text.
- u64 values above 2^53 (`neverExpiresAtMs`, counters) are decimal strings.
  Session transcripts also give `issuedAtMsText` and `expiresAtMsText`, because
  `JSON.parse` rounds the wire's `i64::MAX`/`u64::MAX` numbers.

Each checkable entry has an `id` and a `side`:

- `client`: what a client produces or must refuse.
- `host`: what only the host enforces.
- `both`: both sides use it, for example a frame both seal and open.

Entries with `"kind": "rule"` state a rule that the public Rust API cannot run:
counter exhaustion, the sealed socket's frame cap, the `issuedAtMs` window and
action-nonce replay. Their `source` names the code they come from.

A refusal is recorded as `error`, using the host's names:
- `SealedError` as `handshake`, `hostProof`, `frame` or `exhausted`.
- `HostProofError` as `invalidOrigin`, `invalidNonce`, `invalidHostKey`, `pinMismatch` or `invalidSignature`.
- `PairingError` as its variant name, for example `ChallengeReplayed`.

These match the `reason` values in `clients/chrome/link`.

### Fixed inputs

- Keys: `scalar(label) = SHA-256("cupola-crypto-oracle-v1/" || label)`.
  Labels include `device/1`, `device/2`, `host/primary`, `host/impostor`,
  `sealed/client` and `sealed/server`. Each file also gives the private keys
  themselves.
- Channel `rfc7748` uses RFC 7748 section 6.1 keys and the `0x5c` host key. It
  reproduces `tests/contracts/native/sealed-v1.json` exactly, and the generator
  checks that.
- Clocks start at `T0 = 1763251200000` (2025-11-16T00:00:00Z).
- P-256 signatures are RFC 6979 deterministic, so they are byte-exact. WebCrypto
  signs with random nonces, so a TypeScript signer must verify these signatures
  rather than reproduce them.

### Frame error steps

`sealed.json` `frameErrors[].steps` are frames read in order by a fresh opener
with the named key (`openWith`), starting at counter 0. Each step either opens
(`opens`: the text) or is refused (`error`). A refused frame does not advance
the counter. The steps cover a bad tag, altered ciphertext, truncation, a
frame shorter than the tag, an empty frame, replay, reordering, skipping, the
wrong direction, the wrong key, an appended byte, and a client opening its own
frame.

### PairingState scenarios

`pairing.json` `scenarios[].steps` are calls on one production `PairingState`,
in order, starting empty. Each step has `op`, `args` and `result` (`{"ok": …}` or
`{"error": "<PairingError>"}`). The `op` names are the Rust methods in camelCase.
Production makes some values at random: offer ids, secrets, human codes, device
and challenge ids, nonces and tokens. These appear as `$name`, defined by the
step that returned them; `$secret1First42` and `$secret1Padded` are derived as
their names say. A signature argument says how to make the signature
(`signWith` a device, over the session transcript of a named challenge,
optionally with an `override`, flipped bit, zeroed `s` or truncation) rather
than giving bytes, because the bytes depend on a random challenge.

## How the vectors are made trustworthy

Production code computes each value wherever the public API allows:
`HostKey::from_secret_bytes`/`prove`, `verify_host_proof`, the transcript
builders, `PairingState`, `verify_action_signature`, `session_expiration_deadline`,
the sealed `accept`, and the sealed message types (`Hello`, `Welcome`,
`Opening`, `Renewal`, `RenewAnswer`, `RenewedSession`).

The sealed channel's X25519 key is always random in production (ring). The
generator therefore holds a reference channel: a TweetNaCl-style X25519, ring
HKDF and ring ChaCha20-Poly1305. `reference_channel_matches_production` proves
it equal to production on every run:
- 16 real handshakes with production `accept` (production host) and `Initiator`
  (production client) interoperate with the reference in both directions.
- Production's opener refuses each frame error class exactly as the reference
  does.
- Every welcome case gets the same verdict from production `Initiator::finish`
  as from the reference.

`x25519_reference_matches_rfc_7748` checks the X25519 code against RFC 7748
sections 5.2 and 6.1. The generator also checks that channel `rfc7748` matches
`sealed-v1.json`, which production's own private key schedule wrote.

Three rules are taken from source rather than run, and are marked
`"kind": "rule"`: the `issuedAtMs` window, action-nonce replay and the sealed
frame cap. Those checks are private, store-backed, or happen in the WebSocket
layer.

## Not covered

- Host-side link parsing does not exist: the link is parsed only by clients.
  `clients/chrome/link/tests/cases.ts` holds the refused-link cases.
- The rescue route (`crates/wonderd/src/rescue.rs`) signs with its own window
  and nonce rules and is not included.
- Session cookies and HTTP status codes are not included; they are the route
  oracles' job.
