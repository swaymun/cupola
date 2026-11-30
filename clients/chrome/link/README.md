# @cupola/link

The cryptography Cupola for Chrome needs to pair with Cupola Host and talk to it
over the sealed channel, written for the browser: the same transcripts, keys and
frames as the phone (`apps/native/Sources/WonderPairing`) and the host
(`crates/wonder-api/src/pairing*.rs`, `crates/wonderd/src/rpc/sealed.rs`).

No networking: pure functions plus an IndexedDB key store. A caller supplies
the HTTP requests and the WebSocket.

- **WebCrypto** does the device key (ECDSA P-256, non-extractable), SHA-256,
  HKDF-SHA256 and X25519. X25519 needs a browser whose WebCrypto has it (Chrome
  133 or later); there is deliberately no fallback, so `SealedInitiator.create()`
  throws where it is missing.
- **ChaCha20-Poly1305** is not in WebCrypto. It comes from
  [`@noble/ciphers`](https://github.com/paulmillr/noble-ciphers) 2.4.0 (MIT,
  audited), pinned exactly; it is the only dependency. Its two 32-byte direction
  keys live in JavaScript memory for the life of one connection.

Check: `./check.sh` (frozen install, typecheck, bun run, headless Chromium run).
Tests read `tests/contracts/native/signing-v1.json` and `sealed-v1.json` from the
repository directly.

## Device key

```ts
import { loadOrCreateDeviceIdentity, loadDeviceIdentity, deleteDeviceIdentity } from "@cupola/link";

const device = await loadOrCreateDeviceIdentity();   // IndexedDB "cupola-link", record "device"
device.publicJwk;                                     // { kty: "EC", crv: "P-256", x, y } for the host
await device.sign(bytes);                             // base64url raw r||s (64 bytes)
```

The private key is created with `extractable: false` and stored as a
`CryptoKey`, so it can sign after a reload or browser restart but can never be
exported. It is bound to the extension's origin; it is software protection, not
hardware like the phone's Secure Enclave. `loadDeviceIdentity()` returns `null`
when there is no key; a key is replaced only after `deleteDeviceIdentity()`
(the host then needs this device paired again). Pass `{ database, name }` to use
another store.

## Pairing

```ts
import { parsePairingLink, pairingClaimBody, pairingCodeBody, parseAddress,
         verifyHostProof, validateChallenge, verificationCode, verificationCodeDisplay, signChallenge } from "@cupola/link";

const link = parsePairingLink(text);  // {origin}/pair#secret=…&offerId=…&hostInstallationId=…[&hostKey=…]
// Optional, before sending anything: GET {origin}/api/v1/host/proof?nonce=<32 hex>
if (link.hostKey) await verifyHostProof(link.hostKey, link.origin, nonce, proof);

// POST {origin}/api/v1/pairing/claim
const body = pairingClaimBody(link, device, { label: "Chrome on Studio", model: "Chrome" });
// …or POST {address}/api/v1/pairing/code with a typed code:
const codeBody = pairingCodeBody(code, device, { label, model });    // origin: parseAddress(typed)

// The host answers { deviceId, challenge }.
validateChallenge(challenge, { origin: link.origin, hostInstallationId: link.hostInstallationId,
                               deviceId, offerId: link.offerId });
show(verificationCodeDisplay(await verificationCode(challenge)));  // "123 456", compared with `cupola pair`
// POST {origin}/api/v1/pairing/session until it stops answering 409
const signed = await signChallenge(challenge, device);   // { challengeId, signature }
```

`sessionExpiration` defaults to `"never"`, as the phone sends. Save
`link.hostKey` as the host key pin: the sealed channel needs it.

The same `signChallenge` answers `auth.challenge` and a sealed renewal challenge.
`sessionTranscript(challenge)` and `actionTranscript(fields)` return the exact
signed bytes; `bodySha256Hex({ json })` hashes an action's canonical JSON
(`canonicalJson`, which writes what the host's `serde_json` writes; integers only).

## Host key pin and proof

- `hostKeyPin(spkiDer)`: base64url SHA-256 of the P-256 SPKI DER.
- `verifyHostProof(pin, origin, nonce, { hostKey, signature })`: resolves, or
  throws `HostProofError` with `reason` `invalidOrigin`, `invalidNonce`,
  `invalidHostKey`, `pinMismatch` or `invalidSignature`, in the host's order.

## Sealed channel

```ts
import { SealedInitiator } from "@cupola/link";

const initiator = await SealedInitiator.create();      // fresh X25519 key per connection
socket.send(initiator.hello());                         // text: {"v":"wonder-sealed-v1","clientKey":…}
const channel = await initiator.finish(welcomeText, { pin: savedPin, origin: dialedOrigin });

socket.send(channel.seal(JSON.stringify({ session: sessionToken })));   // binary frames from here on
const reply = channel.openText(new Uint8Array(binaryFrame));
```

`finish` throws `SealedError` with `reason` `"handshake"` (malformed welcome,
bad or small-order server key) or `"hostProof"` (another key, origin or
handshake). `open` throws `"frame"` for an altered, truncated, replayed,
skipped or reordered frame: frame numbers are implicit, so frames open only in
the order they were sealed. As on the host, a refused frame does not move the
counters; **close the connection on any error** and open a new one. `"exhausted"`
means 2^64−1 frames in one direction.
