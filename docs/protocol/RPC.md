# Cupola RPC

Cupola RPC is how any program drives a Cupola host: the `cupola` CLI, a desktop
app, your own scripts and agents, and later the iOS app. It is JSON-RPC 2.0 over
two transports, with one method table, one schema and the host's existing
authentication. Like Codex's app-server or Pi's RPC mode, it is a protocol, not an
agent: the host runs Codex, Claude Code, OpenCode and Cursor; Cupola RPC lets you list
Projects and threads, send messages, answer approvals, pair devices and follow
what happens.

- Schema: [`tests/contracts/rpc/wonder-rpc-v1.schema.json`](../../tests/contracts/rpc/wonder-rpc-v1.schema.json),
  written by the Rust host's generator and fixed since. The host's method table is
  [`clients/t3/cupola/modules/rpc-core/src/protocol.ts`](../../clients/t3/cupola/modules/rpc-core/src/protocol.ts);
  its test fails when a method there has no row in the table below.

## Quick start

On the computer that runs the host (`cupola start`):

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"me"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"devices.list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"threads.read","params":{"threadId":"nope"}}' \
  | cupola rpc
```

```json
{"jsonrpc":"2.0","id":1,"result":{"authority":"owner","protocolVersion":1,"methods":["initialize","auth.challenge",…],…}}
{"jsonrpc":"2.0","id":2,"result":[]}
{"jsonrpc":"2.0","id":3,"error":{"code":-32004,"message":"Not found.","data":{"httpStatus":404}}}
```

`cupola rpc` exits once its input ends and every request has been answered,
including the `null`-ID errors for lines the host could not read.
Keep its input open to keep receiving event notifications.

## HTTP batch archive

`GET /api/v1/projects` advertises `archiveVersion: 3` when the host accepts
`POST /api/v1/projects/{projectId}/threads/archive` (the existing owner/device
authentication applies). Send `{"threads":[{"reference":"codex:…","conversationId":"…"}]}`.
`conversationId` is optional for a provider-only catalog row. The host validates
an attached row's reference and Project ownership (or overlapping folder membership) before changing it. Saved conversations in the Project remain archivable after their folder is removed.

The request must contain 1–50 distinct references; invalid size or duplicates
return 422 before any writes. Items run in request order with a 12-second
whole-batch deadline. HTTP 200 returns `{"results":[{"reference":"codex:…",
"conversationId":"…"},{"reference":"claude:…","error":"…"}]}` in the same
order, including a failure for each unconfirmed or unattempted item after the
deadline. A lost response may follow a completed archive; retry is idempotent.
Each item retains the single-thread working/pending-send/review/update guards.
Codex threads using this computer's sign-in archive in Codex too; other providers
archive in Cupola. Clients remove only confirmed successes and retain failures
for retry. Older hosts can use a bounded, ordered batch of the existing attach
and conversation PATCH operations. No JSON-RPC method is added here.

## HTTP settle

A settled chat is done for now: it stays in Chats under Settled instead of
being archived. Nothing is stopped, cancelled or archived, in Cupola or in the
provider. No JSON-RPC method is added; devices reach these routes through
`http.request`, like batch archive.

**Version.** `GET /api/v1/projects` answers `"settleVersion": 1` when the host
has everything below. An older host omits it and refuses the route, the
`settled` parameter (its list queries reject unknown parameters) and has no
`settledAt`; a client must not send any of them without the flag.

```json
{"projects": […], "archiveVersion": 3, "settleVersion": 1, …}
```

**The field.** A list row carries `settledAt` (RFC 3339) while the chat is
settled, and omits it otherwise. Provider-only rows never have it. Old phones
ignore the key and show the chat in its usual place.

```json
{"reference": "codex:0199…", "conversationId": "5b1e…", "title": "Fix login",
 "family": "codex", "updatedAt": 1794609116, "isPinned": false,
 "hasUnread": false, "isWorking": false, "settledAt": "2026-11-14T10:05:00.000Z"}
```

**The rule.** The host decides; clients only read `settledAt`. A chat is
settled when it has a settle time, nothing happened in Cupola after it, and
nothing is running or waiting on it:

- Activity in Cupola after the settle (a send delivered, a reply completed,
  an automation's post) ends it on read: the chat's last activity is later
  than `settledAt`. Nothing is written.
- Work seen when a list is read (a turn, the computer's desktop activity,
  background work, a question or permission waiting on the computer, a
  queued send or a pending approval) lists the row without `settledAt` and
  clears the settle, so the chat stays back after the work ends. A read that
  clears anything sends one `native_status` event.
- A pin clears it. So does an unsettle.
- Rename, read and unread, archive, restore, notification level and the
  provider's own catalog time do not. An archived chat keeps its settle time
  and shows under Settled again when restored.

Example: a chat settled at 10:05 gets a reply at 10:20. Its row reads
without `settledAt` from then on, with no event about the settle itself (the
reply's own events already make clients read the list again).

**Settle and unsettle.** `POST /api/v1/projects/{projectId}/threads/settle`
with `{"settled": true|false, "threads": [{"reference", "conversationId"?,
"seenUpdatedAt"?}]}`. Limits as batch archive: 1–50 distinct references, else
422 before any write; a 12-second whole-batch deadline; items run in request
order. A settle attaches a provider-only row first (as archive does).
`seenUpdatedAt` is the row's `updatedAt` as the client last listed it; newer
activity refuses the item. A settle is refused, never forced, while the chat
works or waits on an answer. Settling unpins; a chat that is still settled
keeps its first `settledAt`. An unsettle never attaches: a row with no
`conversationId`, or a chat that is not settled, succeeds as a no-op. HTTP 200
answers each item in order; one `native_status` event follows a batch that
changed anything.

```json
{"settled": true, "threads": [
  {"reference": "wonder:5b1e…", "conversationId": "5b1e…", "seenUpdatedAt": 1794609116},
  {"reference": "codex:0199…"},
  {"reference": "codex:0042…", "conversationId": "77aa…"}]}
```

```json
{"results": [
  {"reference": "wonder:5b1e…", "conversationId": "5b1e…", "settledAt": "2026-11-14T10:05:00.000Z"},
  {"reference": "codex:0199…", "conversationId": "c3d4…", "settledAt": "2026-11-14T10:05:00.012Z"},
  {"reference": "codex:0042…", "error": "This chat is still working or waiting for an answer. Settle it when it finishes."}]}
```

Other item errors: "Restore this chat before settling it.", "This chat has
new activity. Settle it again if it is done.", "This thread's identity
changed. Reopen it and try again." and, past the deadline, "The change could
not be confirmed in time. Try again."

**Lists.** `GET /api/v1/projects/{projectId}/threads` and
`GET /api/v1/threads/recent` take `settled=include` (the default: settled
chats stay in the page with `settledAt`, which is what an old phone gets) or
`settled=exclude` (left out; settled chats do not count toward `limit`).

`GET /api/v1/projects/{projectId}/threads/settled?limit=&before=&beforeId=`
lists a Project's settled chats, newest `settledAt` first, then
`conversationId` ascending. `limit` is 0–50 (default 25; 0 answers only the
count). Pass the previous page's `next` as `before` and `beforeId` (both or
neither, else 400). It is paged straight from the store: no cursor expires.
A row found working is left out and its settle cleared, as above.

```json
GET /api/v1/projects/p1/threads/settled?limit=1
{"threads": [{"reference": "wonder:5b1e…", "conversationId": "5b1e…", …,
  "settledAt": "2026-11-14T10:05:00.000Z"}],
 "count": 2,
 "next": {"before": "2026-11-14T10:05:00.000Z", "beforeId": "5b1e…"},
 "partial": []}
```

## Transports

| Transport | Who | Framing | Authentication |
|---|---|---|---|
| `cupola rpc` (stdio) | Programs on the host computer, as its owner | One JSON message per line (UTF-8, `\n`), both ways | The loopback capability in the host's data directory (`~/.cupola/headless/loopback-capability`), read by `cupola` itself. Anyone who can read that file is the owner. |
| `GET /api/v1/rpc` (WebSocket) | Paired devices, over the host's public HTTPS origin; the local owner on loopback | One JSON message per text frame | Paired device: the `__Host-wonder_session` cookie and exact `Origin` on the upgrade, then the session's CSRF token and a signed challenge in `initialize`. Owner: the `x-wonder-loopback-capability` header. |
| `GET /api/v1/rpc/sealed` (WebSocket) | Paired devices on any trusted origin; the only RPC on the relay address | Two JSON handshake text frames, then one sealed JSON message per binary frame | Exact route `Origin` (or an allow-listed extension's; see [Browser extension clients](#browser-extension-clients)) and **no cookie** on the upgrade; the host proves its pinned key in the handshake; the session is the first sealed frame; then `auth.challenge` and `initialize` as on `/api/v1/rpc`. See [Sealed transport](#sealed-transport). |

Claude's file tools and commands cannot open the data directory, so the
capability file stays closed to them; on macOS that includes its
`/System/Volumes/Data` spelling.

`cupola rpc` is a relay to the loopback WebSocket, so both transports have the
same behavior. Responses can arrive in any order; match them by `id`. Binary
frames are refused.

## Messages

Requests, responses and notifications are JSON-RPC 2.0:

```json
{"jsonrpc":"2.0","id":7,"method":"threads.list","params":{"projectId":"…"}}
{"jsonrpc":"2.0","id":7,"result":{"threads":[…],"nextCursor":null,"partial":[]}}
{"jsonrpc":"2.0","method":"event","params":{"subscriptionId":"…","event":{…}}}
```

- `id` is a number or string. A request without one is a notification; the host
  defines none from clients and ignores them.
- `params` is an object (or omitted for methods without params). Unknown params
  are refused with `-32602`, so a typo never silently changes meaning.
- Batches (JSON arrays) are not supported in version 1.
- A method that answers with no body (a route's `204`) returns `{}`.

## Sessions: `initialize`

Every connection starts with `initialize`. Before it, only `initialize` and
`auth.challenge` are served; anything else returns `-32090`.

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "protocolVersion": 1,
  "clientInfo": {"name": "my-client", "version": "0.3"},
  "capabilities": {"compactView": false},
  "auth": {"deviceId":"…","csrfToken":"…","challengeId":"…","signature":"…"}
}}
```

The result names the protocol version, the host (`serverInfo`, `hostEpoch`,
`hostInstallationId`), who you are (`authority`: `owner` or `device`, with
`deviceId`), every method and notification this host serves, and `capabilities`:
`compactView`, `eventBatches` (`events.subscribe` accepts `batch: true`; see
Events), `historyCompression` (the codecs `http.request` may use for stored
history, today `["deflate-raw"]`), `openAgentFamilies` (`http.request` accepts
`openFamilies`) and the limits `maxInFlight` and
`maxRequestBytes`. Use an optional feature only when the host advertises it:
older hosts refuse the unknown field. `serverInfo.version` is the host's release
(what `cupola --version` prints), not a protocol version.

**Versioning.** `protocolVersion` is a major version. A host that does not speak
the client's version answers `-32093` with `data.supported`. Within a major version
changes are additive only: new methods, new optional params, new result fields
and new notifications. Clients ignore unknown result fields and enable a feature
only when its method is listed in `initialize`'s `methods`. Removing or changing
the meaning of anything is a new major version, served alongside the old one for a
compatibility window. The method results reuse the HTTP API's v1 contract
(`serverInfo.apiVersion`), so its compatibility rules
([`packages/protocol/README.md`](../../packages/protocol/README.md)) apply to them.

**Capabilities.** `capabilities.compactView` asks for the compact conversation view
(the HTTP API's `x-wonder-history-view: compact`) in `threads.read` and events.

### Authentication per transport

- **Owner (`cupola rpc`, or loopback with the capability).** No `auth`. The owner
  can do what the owner can do over loopback HTTP today, including pairing. It
  cannot answer approvals: today only a paired device can, with a signature.
  `auth.challenge` is refused (`-32003`): only a paired device signs in with one.
- **Paired device (`/api/v1/rpc` over the public origin).** The upgrade request
  must carry the device's session cookie and the exact public `Origin`, as for
  `/api/v1/events`. Then:
  1. `auth.challenge` returns a one-time challenge (the same as
     `GET /api/v1/events/challenge`).
  2. `initialize` with `auth`: the device ID, the CSRF token issued with the
     session, the challenge ID and the device key's signature over the challenge
     transcript (P-256, raw `r||s`, unpadded base64url; see
     `clients/t3/cupola/api/src/transcript.ts` and `tests/contracts/native/signing-v1.json`).

  Each later call carries the session and CSRF token into the route, so the
  session is checked on every call. The socket closes as soon as the device is
  revoked or its session expires.

### Sealed transport

The relay route is a Cloudflare Tunnel, whose edge ends TLS and could read
plaintext. So the relay address serves `/api/v1/rpc/sealed` and nothing else:
the host answers `404` to every other device path there (pairing, events,
artifacts, plain RPC), and the tunnel's ingress rule forwards no other path.
MCP and its sign-in routes keep their own boundary instead, which accepts only
the host's tailnet address or loopback and answers `403` to any other `Host`,
the relay address included (`503` while the tailnet address is not ready). The edge
sees ciphertext only (`clients/t3/cupola/modules/sealed/src/channel.ts`; design in
[RELAY.md](RELAY.md)). Phones pair on the
home network or Tailscale; the relay origin then appears in `host.status`
`routes`.

Each route accepts only its own origin: on the relay address (by `Host`) only
the relay origin, on a home network listener only that listener's origin, and
on loopback neither a home origin nor the relay origin for another address.
The Cupola extension, whose `Origin` names only itself, is bound to the route
its `Host` names instead ([Browser extension clients](#browser-extension-clients)).
At most 32 sealed handshakes run at once, and on the relay address one client
(Cloudflare's `CF-Connecting-IP`, an IPv6 address by its /64) holds at most 4 of
them; past either limit the upgrade gets `503` with `Retry-After`. A frame
larger than a socket's cap (257 KiB of request plus sealing; the plaintext
socket likewise) ends the connection as soon as its header is read. A
connection's unread answers and event frames are held to 128 MiB; an answer that
does not fit is replaced by a `BUSY` (-32092) error, and the call can be repeated
once the client reads, while event frames wait for room (the journal keeps them). The sealed session retains the home listener's identity
through authentication and every routed call, just as the plaintext socket
does. A client-supplied origin cannot supply that listener identity. The handshake:

1. The client opens the socket with its exact `Origin` and no cookie, and sends
   `{"v":"wonder-sealed-v1","clientKey":<X25519 public key, base64url>}`.
2. The host answers `{"serverKey":<X25519 public key>,"proof":{"hostKey","signature"}}`.
   `proof` is a `HostProof` (`clients/t3/cupola/api/src/protocol.ts`) for the
   client's origin and the nonce `base64url(SHA-256("wonder-sealed-v1\n" ||
   clientKey || serverKey))`. The client checks it against the host key pin from
   pairing (`verify_host_proof`) and stops on a mismatch.
3. Each side derives two ChaCha20-Poly1305 keys with HKDF-SHA256 (salt: that
   SHA-256; input: the X25519 secret; info: `wonder-sealed-v1 client to host` and
   `wonder-sealed-v1 host to client`). Every later frame is binary: the message
   sealed with the 12-byte nonce `0000 || u64 big-endian frame number` in its
   direction, starting at 0, with no associated data.
4. The client's first sealed frame is `{"session":<session token>}`. A session
   the host does not accept gets one sealed JSON-RPC error (`id: null`, -32001)
   and the socket closes. Then the protocol is exactly the one above:
   `auth.challenge` (its origin is the accepted socket route), `initialize` with `auth`,
   calls and events.
5. A device whose session has ended (or was refused in step 4) renews it here,
   because the relay address serves nothing else to renew through. Its first
   sealed frame is instead `{"renew":{"deviceId":<id>}}`. The host answers
   `{"challenge":<Challenge>}`: a one-time challenge for that device and the
   origin this socket arrived on, as `POST /api/v1/pairing/session/refresh-challenge`
   issues. The device signs its canonical transcript with its paired key and
   sends `{"challengeId","signature"}`; the host checks it exactly as
   `POST /api/v1/pairing/session` does (confirmed, not revoked, pairing not
   expired, the paired key) and answers
   `{"renewed":{"sessionToken","csrfToken","deviceId","hostInstallationId","expiresAtMs"?}}`.
   The socket then continues as one opened with that session; the device
   saves it and runs `auth.challenge` and `initialize` with the new CSRF token.
   Nothing else is read before the signed answer, only the challenge issued on
   this socket is accepted, and renewal shares the handshake's slot and 10
   second limit. A refusal is the same sealed `-32001` error and close; it means
   the device must pair again. A host without renewal closes the socket
   without answering `renew`; a client should then say that connecting on the
   home network or Tailscale will sign it in again, not that it must pair.

A frame that does not open (altered, reordered, replayed, cut short) or a text
frame after the handshake closes the socket; reconnect and resume events from
the last cursor. The handshake must finish within 10 seconds.

The plan called for Noise IK with the device key; the phone's device key is a
Secure Enclave signing key that cannot do key agreement, so the device proves
itself with its session and challenge signature inside the channel instead.
Clients must not send the session cookie, or any other credential, on the
relay address outside this channel.

The phone reaches the rest of its HTTP API through the channel with
`http.request`: the call runs with the channel's session and CSRF token
through the same router and checks as on the home network, and returns the
route's status and body. `compact: true` asks for the compact conversation view
for that call. `responseCompression: "deflate-raw"` (only when `initialize`
listed it in `historyCompression`) compresses stored-history reads; the result
then has `bodyEncoding` and `uncompressedBytes`, and other calls stay
uncompressed. `openFamilies: true` (only when `initialize` advertised
`openAgentFamilies`) is the HTTP API's `x-wonder-agent-families: open`: the app
reads a chat family it doesn't know, so thread lists may include T3 Code threads
on agents Cupola has no family for. The result also carries the route's `contentType`, `errorCode`
and, for a phone-sized picture, `previewSha256`. It is refused on every other connection, and each
request and answer is bounded by the frame limits above (256 KB in, 16 MB
out). Resumable attachment uploads work through `http.request` too: use
chunks of at most 128 KiB decoded so base64 and the request envelope fit the
256 KiB inbound frame. Home network and Tailscale HTTP allow 4 MiB chunks.

**Host proof over HTTP.** Every pairing link carries `hostKey=<pin>`, the
base64url SHA-256 of the host key's SPKI (`pairing.offer` also returns it as
`hostKeyPin`). On any route, before it sends a session, a phone can call
`GET /api/v1/host/proof?nonce=<32 hex digits>` with that route's exact `Origin`
and no credential. The host answers the same `HostProof` for the origin the
request matched, never another one, and that nonce. The nonce must be hex, so
this route can never sign a sealed handshake nonce (43 base64url characters)
under the same transcript. Each origin gets at most 60 proofs a minute; past
that the answer is `429` with `Retry-After`.

### Browser extension clients

The Cupola for Chrome extension cannot send a route's origin: Chrome sets its
`Origin` to `chrome-extension://<id>` on every request and socket it makes, and
a web page cannot send that origin at all. So the host accepts an extension
origin by its ID, and binds what it signs to the address the request arrived
on instead.

**Who is trusted.** `Origin` must be exactly `chrome-extension://<id>`
(lowercase, no trailing slash) where `<id>` is:

- `opdmahlgoaegonlapbkioboiecjngegb`, the Cupola extension (fixed by the `key`
  in its manifest), always; or
- an ID the owner lists in the host's `config.json` (the file `cupola setup`
  writes in the host's state folder) as
  `"extensionIds": ["abcdefghijklmnopabcdefghijklmnop"]`, for an unpacked or
  development build with another key. Each entry must be a Chrome extension ID
  (32 letters `a`–`p`), or the host refuses to start. The supervisor passes the
  list to the daemon as `WONDER_EXTENSION_IDS` (comma-separated; the daemon
  drops anything that is not an ID). Restart the host after changing it.

Every other `chrome-extension://` origin, `Origin: null`, a missing `Origin`
and any web origin are refused (`403 origin rejected`). Why an allow-list: any
other extension installed in the same Chrome sends its own
`chrome-extension://` origin, so trusting the scheme would let all of them try.

**Where.** Only on the routes that need no cookie: `POST /api/v1/pairing/claim`,
`/code`, `/local` (the TypeScript host only, below), `/session`,
`/session/refresh-challenge`, `GET /api/v1/host/proof` and
`GET /api/v1/rpc/sealed`. In practice the extension cannot use
`GET /api/v1/host/proof`: Chrome sends no `Origin` on a `GET` from the
extension's service worker (measured in Chrome; its `POST` requests and
WebSocket upgrades do carry `Origin`), so the route answers it `403 origin
rejected`, as it answers any request without `Origin`. The extension proves the
host through the sealed handshake instead: it opens `GET /api/v1/rpc/sealed`,
checks the handshake's host proof against the pin from the pairing link, and
closes the socket, before the link's secret goes anywhere. The host-proof route
is not relaxed for it. Every cookie route, `/api/v1/rpc`, `/api/v1/events`
and MCP refuse the extension's origin exactly as before
(`403`), with or without a session cookie; the extension reaches the HTTP API
only through `http.request` inside the sealed channel. No CORS headers are
sent. Pairing still needs the owner's confirmation, rate limits are unchanged,
and the relay address still serves `/api/v1/rpc/sealed` only.

**The route string.** Where a phone's challenge and proof name the origin it
sent, an extension's name the route the request arrived on, read from `Host`
(and the URI authority, which must agree):

| The extension connects to | Route string it signs and verifies |
|---|---|
| This computer: `http://127.0.0.1:3777` (also `localhost` or `[::1]`, any port) | `http://` + the `Host` it sent, lowercased: `http://127.0.0.1:3777` |
| Tailscale or the owner's custom origin: `https://<name>.ts.net` | that trusted origin: `https://<name>.ts.net` |
| The relay: `wss://r-<label>.getcupola.app` (sealed RPC only) | the relay origin: `https://r-<label>.getcupola.app` |
| A home network listener | refused, as before (a browser cannot trust its certificate) |

In each case the route string is the URL's origin as the browser itself
computes it (`new URL(url).origin`, with `wss:` read as `https:`), so a client
derives it from the address it dialed, never from its own origin. A request
whose `Host` names none of these is refused. A signature made for one route
does not verify on another: `localhost` and `127.0.0.1` are different routes.
Loopback needs no public origin to be ready; the Tailscale and custom routes
answer `503` until theirs is.

**Exact strings.** Signatures are P-256 over the UTF-8 bytes shown (lines joined
by `\n`, no trailing newline); signatures and keys are unpadded base64url.

- *Host proof* (`GET /api/v1/host/proof?nonce=<32 hex>` and step 2 of the
  sealed handshake) is the host key's signature over
  `wonder-host-proof-v1\n<route string>\n<nonce>`. The extension checks the
  sealed handshake's proof with `verify_host_proof` against the pin from the
  pairing link (it cannot call the `GET` route; see **Where** above). On loopback,
  `GET http://127.0.0.1:3777/api/v1/host/proof?nonce=0123456789abcdef0123456789abcdef`
  signs

  ```text
  wonder-host-proof-v1
  http://127.0.0.1:3777
  0123456789abcdef0123456789abcdef
  ```

  Over Tailscale the same request to `https://studio.tail1234.ts.net` signs
  `wonder-host-proof-v1\nhttps://studio.tail1234.ts.net\n0123456789abcdef0123456789abcdef`.
  The sealed handshake on the relay signs
  `wonder-host-proof-v1\nhttps://r-k7xq2abcdefghijklmnopqrstu.getcupola.app\n<base64url(SHA-256("wonder-sealed-v1\n" || clientKey || serverKey))>`,
  where the keys are the raw 32-byte X25519 public keys.
- *Session challenge* (`wonder-session-v1`, `clients/t3/cupola/api/src/transcript.ts`)
  is the device key's signature over
  `wonder-session-v1\n<deviceId>\n<challengeId>\n<nonce>\n<origin>\n<hostInstallationId>\n<issuedAtMs>\n<expiresAtMs>`,
  with `<origin>` copied from the challenge the host issued. Which origin that
  is depends on the route that issued it:
  - The challenge in the **claim** answer (`/claim`, `/code`) names the offer's
    origin, the one in the pairing link (`https://studio.tail1234.ts.net` for a
    main-route link), whichever route the claim arrived on. Its SHA-256 is also
    the verification code the owner compares: the digest's first 4 bytes as a
    big-endian unsigned integer, mod 1 000 000, zero-padded to six digits
    (`272098`; clients show `272 098`). For the example challenge of
    `tests/oracle/crypto/pairing.json` (digest `b36d1b62…`), `0xb36d1b62` is
    3010272098 and the code is `272098`. The extension signs that challenge
    for `POST /api/v1/pairing/session`.
  - A **refresh** challenge (`POST /api/v1/pairing/session/refresh-challenge`),
    a sealed **renewal** challenge and **`auth.challenge`** name the route
    string. On loopback, for a challenge the host returned as
    `{"deviceId":"device-7f3a","challengeId":"challenge-91be","nonce":"nonce-q2Vf8","origin":"http://127.0.0.1:3777","hostInstallationId":"install-1c6d","issuedAtMs":1762992000000,"expiresAtMs":1762992060000,…}`,
    the signed bytes are:

    ```text
    wonder-session-v1
    device-7f3a
    challenge-91be
    nonce-q2Vf8
    http://127.0.0.1:3777
    install-1c6d
    1762992000000
    1762992060000
    ```

    Over Tailscale the fifth line is `https://studio.tail1234.ts.net`; over
    the relay (`auth.challenge` and renewal only) it is
    `https://r-k7xq2abcdefghijklmnopqrstu.getcupola.app`.

  A client signs what the host sent and checks that `origin` equals the route
  string it expects before signing; it never substitutes its own
  `chrome-extension://` origin.

Calls the extension makes inside a sealed channel opened on loopback carry the
loopback route string internally; the network can never present it as an
`Origin` on a cookie route (trusted public origins are `https://` and not
loopback). Decisions and reasons are recorded in the CHROME-H1 unit report.

Pairing a new device stays an owner decision (`pairing.*`). Claiming an offer and
creating a session remain the public HTTP routes the phone uses today
(`/api/v1/pairing/code`, `/claim`, `/session`), because they happen before the
device has a session. They are not served on the relay address.

Before calling `pairing.confirm`, ask the person to read the six-digit
verification code from their phone and pass it as `code` with the pending
`deviceId`, with or without the space (`"272 098"` or `"272098"`; a hyphen is
also accepted). The daemon refuses a missing code (`400`) and a wrong one
(`403 {"error":"verification_mismatch"}`). The third wrong code for a pending
device withdraws its offer and its claim (`403
{"error":"verification_withdrawn"}`): the phone gets no session, the right code
afterwards answers `404`, and the person runs `cupola pair` again.
`pairing.pending` returns device metadata only; neither RPC events nor
`cupola pair --json` disclose the code or its challenge. An interactive
`cupola pair` terminal asks for the phone's code and shows the matched code
only after the daemon accepts it.

Why six digits are enough: every field the code is derived from is the host's
(`challengeId` and `deviceId` are fresh UUIDs, `nonce` is 32 random bytes,
`issuedAtMs`/`expiresAtMs` its clock), so a claimant cannot choose or grind its
code; an offer takes one claim (a second claim answers `410`), so each offer
yields one code; and three wrong guesses withdraw it. A claimant racing the
real phone to an offer matches the phone's code with probability 1 in 10^6, and
the real phone's own claim is then refused, which the person sees.

Each `pairing.pending` entry and each `devices.list` entry carries `kind`:
`"phone"`, `"tablet"` or `"browser"`, derived from the `model` the device's
claim sent (`iPad…` is a tablet; a browser's name, such as the `"Chrome"` that
Cupola for Chrome sends, is a browser; anything else, including no model, is a
phone, as every device read before). `cupola devices` shows it, and
`cupola pair` says "device" instead of "phone" to a browser or tablet. Older
hosts omit `kind`; read a missing one as `"phone"`.

**A browser on this computer.** `cupola pair --route loopback` prints an offer
at once for a device on this computer: the browser dials the host on loopback
and uses the link only for its key, offer and secret, so the command does not
wait for the public origin's `/healthz` (up to 120 s with other routes). It
asks for `pairing.offer` with `{"route":"loopback"}`: the link names the main
route's origin, or `https://localhost` while there is none, so neither
Tailscale nor the home network listener is needed. With other routes, while the public origin does not answer
yet, `cupola pair --json` first prints `{"event":"waiting","origin":…}` (every
JSON line is flushed as it is written, and stdin need not be a terminal); the
offer follows once the origin answers.

**Connecting a browser in one step (TypeScript host).** Cupola for Chrome does
not need `cupola pair` and its link on the computer it runs on. Its connect
page asks the host directly, and the owner approves once, on this computer. The
Rust host does not serve these routes (`404`); the extension then falls back to
the pasted link above.

`POST /api/v1/pairing/local` (public pairing: an allowed extension origin from
the list above, on a loopback route; anything else is `403 origin rejected`, or
`404` off loopback) with `{"publicKey": <JWK>, "label", "model"?,
"sessionExpiration"?}` (the claim's fields, no offer or secret) opens a request
for that key. The host chooses how the owner approves:

- *The "Allow" alert* (Cupola.app on a Mac: `WONDER_LOCAL_APPROVAL_BIN` names a
  program that runs). `200 {"approval":"alert","claim":{deviceId,challenge},
  "hostKey":<pin>}`; the owner answers the alert, and the browser signs the
  challenge at `/session` (`409` until allowed). One alert at a time (`409`).
- *One command*, everywhere else (Linux, Windows, a Mac without the app or with
  its helper missing). `202 {"approval":"command","state":"waiting","code":
  "123 456","command":"cupola allow 123 456","fingerprint":"1a2b 3c4d",
  "expiresAtMs","hostKey":<pin>}`. Nothing is claimed yet. The page shows the
  command; `cupola allow <code>` in a terminal here is the owner's approval.

The code is six random decimal digits, shown `123 456` like a phone's
verification code, and read with or without the space (or a dash);
`cupola allow 123 456` takes the two groups as one code. `fingerprint` is the first 4 bytes, in hex, of
the key's RFC 7638 JWK thumbprint (SHA-256 over
`{"crv":…,"kty":…,"x":…,"y":…}`); the extension computes it from its own key
and refuses an answer naming another, and `cupola allow` prints it. Rules:

- One request at a time. A new request (the page reloaded, another browser)
  replaces the waiting one, whose code stops working at once.
- A code lives 10 minutes and works once.
- 3 wrong codes end the request: a fourth try, even the right code, is refused.
  Anything given to `cupola allow` while a request waits counts, except a
  replaced or ended code, which gets its own answer instead.
- The approval claims exactly the key that opened the request.

The browser polls the same route with `{"check":true,"publicKey":<JWK>}`:
`202 {"state":"waiting","expiresAtMs"}`, then `200 {"state":"allowed","claim":
{deviceId,challenge},"hostKey"}` once allowed (already confirmed: `/session`
answers at once), or `410 {"state":"ended","reason":"expired"|"tooManyTries"|
"replaced"|"used"|"unknown"}`. Opening a request again with a key that was
just allowed answers that claim (`200`, `"state":"allowed"`) instead of a new
code.

`POST /api/v1/pairing/local/allow` `{"code"}` is an owner route: only the CLI's
loopback capability reaches it (an extension or web origin gets `403`; a paired
device's session gets `403`). It claims the waiting request's key, confirms it,
and answers `200 {"deviceId","label","model","fingerprint"}`. Refusals: `403
{"error":"local_code_mismatch","triesLeft"}`, `404 no_local_request`, `400
local_code_malformed` (no request waiting), `410 local_code_expired`,
`local_code_used`, `local_code_replaced` or `local_code_ended`. `cupola allow
CODE` turns each into a sentence; `--json` prints the `200` body with
`"event":"allowed"`. The command has no quotes or characters any shell treats
specially, so it pastes unchanged into PowerShell, cmd and POSIX shells.

## Errors

Errors are JSON-RPC errors. `message` is user language and safe to show as is.

| Code | Meaning |
|---|---|
| -32700 | Not JSON |
| -32600 | Not a JSON-RPC 2.0 request, a batch, a binary frame, or too large |
| -32601 | Unknown method |
| -32602 | Invalid params (missing, wrong type or unknown field) |
| -32603 | Internal error |
| -32090 | Call `initialize` first |
| -32091 | Already initialized |
| -32092 | Busy: too many requests in flight, or too many subscriptions |
| -32093 | Unsupported protocol version (`data.supported` lists the host's) |
| -32001 … -32099 | The route refused with HTTP 4xx: code is `-32000 - (status - 400)`. 401 → -32001 (not signed in, or a signature is missing or wrong), 403 → -32003 (not allowed from this connection), 404 → -32004, 409 → -32009 (conflict: changed, already resolved, idempotency conflict), 410 → -32010 (gone for good: a list cursor expired, so list again; a pairing offer, code or challenge expired or was already used, so start again; a picture or file the message names no longer exists; a computer dialog already closed), 412 → -32012 (a stale approval), 413 → -32013 (too large) |
| -32100 … -32199 | The route failed with HTTP 5xx: `-32100 - (status - 500)`. 503 → -32103 (busy, starting or recovering: retry later) |

A route refusal has `data.httpStatus`, and `data.body` when the route sent a JSON
body, for example `{"error":"idempotency_conflict"}`.

## Methods

Each method is one fixed call to an existing HTTP route of the host, and returns
that route's body. Its rules (validation, authorization, readiness gates) are the
route's: the method table is an allowlist into the router, never a generic
forwarder. The one exception is `http.request`, served only to a paired device
inside the sealed channel, which reaches only that device's own HTTP API. Params and results are in the schema; results reuse the definitions of
[`wonder-http-v1.json`](../../packages/protocol/schemas/wonder-http-v1.json).

Authority: **any** (owner or paired device), **owner** (local owner only),
**signed** (paired device with an action signature), **owner or signed**,
**sealed device** (a paired device inside the sealed channel).

| Method | Authority | Route | What it does |
|---|---|---|---|
| `initialize` | any | — | Opens the session (above). |
| `auth.challenge` | any | `GET /api/v1/events/challenge` | One-time challenge for a paired device's `initialize`. The owner needs none and is refused. |
| `host.status` | any | `GET /api/v1/host/status` | Name, platform, public origin, and whether agents can run now (`execution.ready`). |
| `host.providers` | owner | `GET /api/v1/host/providers` | Each provider runtime on this computer and whether it runs. |
| `media.orphans` | owner | `GET /api/v1/host/media/orphans` | Preview files no conversation names any more and unchanged for `olderThanDays` (default 7): counts, bytes and folders. Changes nothing. |
| `media.prune` | owner | `POST /api/v1/host/media/orphans/prune` | Deletes exactly what `media.orphans` lists, then preview folders left empty. |
| `host.name` | any | `GET /api/v1/host/name` | The name devices show for this computer. |
| `host.rename` | any | `PUT /api/v1/host/name` | Renames it; empty or `null` returns to the computer's own name. |
| `devices.list` | any | `GET /api/v1/devices` | Paired devices, including disconnected ones. |
| `devices.revoke` | owner or signed | `POST /api/v1/devices/{deviceId}/revoke` | Disconnects a device at once. The owner disconnects any device; a paired device signs `device.revoke` (`signed`) and can disconnect only itself (`403` otherwise). |
| `devices.rename` | owner | `PATCH /api/v1/devices/{deviceId}` | Renames a device in the list (`label`). |
| `devices.forget` | owner | `POST /api/v1/devices/{deviceId}/forget` | Removes a disconnected device from the list. |
| `pairing.offer` | owner | `POST /api/v1/pairing/offers` | A pairing offer: link, code and the host key pin the link carries. |
| `pairing.cancel` | owner | `POST /api/v1/pairing/offers/{offerId}/cancel` | Withdraws an unclaimed offer. |
| `pairing.pending` | owner | `GET /api/v1/pairing/pending` | Devices that claimed an offer and wait for a decision. |
| `pairing.confirm` | owner | `POST /api/v1/pairing/pending/{deviceId}/confirm` | Lets a waiting device connect. |
| `pairing.reject` | owner | `POST /api/v1/pairing/pending/{deviceId}/reject` | Refuses it. |
| `relay.status` | any | `GET /api/v1/relay` | Whether the owner allowed the relay here, its state and address. |
| `relay.set` | owner | `PUT /api/v1/relay/settings` | `allowed: true` lets a phone turn the relay on; `false` stops the tunnel and releases the address. |
| `relay.enable` | owner or signed | `POST /api/v1/relay/enable` | Starts the relay with a phone's one-time Worker grant (`grant`, `label`). A device signs `relay.enable` with expected state `allowed`; refused with `403` until the owner allows the relay. |
| `providers.list` | any | `GET /api/v1/providers` | Codex, Claude Code, OpenCode, Cursor: sign-in, models, capabilities. `refresh` checks again. |
| `providers.reconnect` | owner | `POST /api/v1/host/providers/{provider}/reconnect` | Finds and checks a provider again, so it reads a new sign-in. |
| `voice.status` | any | `GET /api/v1/voice` | Whether voice is set up. |
| `voice.setKey` | any | `PUT /api/v1/voice/openai-key` | Saves the OpenAI key voice uses (Keychain on macOS, a 0600 file on Linux). |
| `voice.removeKey` | any | `DELETE /api/v1/voice/openai-key` | Removes it. |
| `voice.dictionary` | owner | `GET /api/v1/voice/dictionary` | The owner's voice words. |
| `voice.updateDictionary` | owner | `PUT /api/v1/voice/dictionary` | `add` / `remove` words; sent to the transcriber when the next voice session starts. |
| `update.work` | owner | `GET /api/v1/host/update/work` | What a restart would interrupt (`running`, `blocksUpdate`). |
| `update.prepare` | owner | `POST /api/v1/host/update/prepare` | Pauses work durably for a restart; refuses if more replies run than `consentedRunning`. |
| `update.cancel` | owner | `POST /api/v1/host/update/cancel` | Lets the host take work again after a restart that did not happen. |
| `projects.list` | any | `GET /api/v1/projects` | Projects and pinned threads. |
| `threads.list` | any | `GET /api/v1/projects/{projectId}/threads` | A page of a Project's threads, newest first (`cursor`, `limit` 1–30). |
| `models.list` | any | `GET /api/v1/agent-options` | The models each provider offers here; `isDefault` marks the one a new thread uses. |
| `threads.create` | any | `POST /api/v1/projects/{projectId}/threads` | Starts a thread in a Project with its first message; idempotent like `threads.send`. |
| `threads.attach` | any | `POST /api/v1/projects/{projectId}/threads/attach` | Gives a listed provider thread without a `conversationId` one. |
| `threads.delegate` | any | `POST /api/v1/conversations/{threadId}/delegations` | Starts a task as a child of a thread, shown in it as an agent task (`wonder_delegate`, as the owner). The child's access, approval and speed are at most the parent's. OpenCode and Cursor run under the owner's own settings, which Cupola cannot lower, so only a parent at Full access (or one under such settings itself) may start or direct them; any other parent gets `permission_escalation`, as `wonder_thread_send` does. |
| `threads.read` | any | `GET /api/v1/conversations/{threadId}` | A thread's messages, newest page first; page back with `before`. |
| `threads.notifications` | any | `GET /api/v1/conversations/{threadId}/notifications` | Reads this computer's stored per-chat notification choice. |
| `threads.moveToWorktree` | any | `POST /api/v1/project-conversations/{threadId}/worktree` | Moves an idle thread onto a new git worktree and branch beside its repository (`branch` optional); returns the new `cwd` and `branch`. The thread keeps its history. |
| `threads.setNotifications` | any | `PUT /api/v1/conversations/{threadId}/notifications` | Persists `notificationLevel`: `default`, `follow` or `mute`; returns the saved choice. |
| `threads.send` | any | `POST /api/v1/conversations/{threadId}/messages` | Sends a message; idempotent (below). `takeOver: true` is Send now on a thread another app on the computer has open (`heldBy` in `/history/activity`): the host stops that app's verified process for the thread, then sends; resending a queued message's `clientMessageId` with it takes that message over. A refusal leaves the message queued with a notice. |
| `threads.queue` | any | `GET /api/v1/conversations/{threadId}/queue` | Messages waiting in a thread's queue, next first. |
| `queue.edit` | any | `POST /api/v1/conversations/{threadId}/queue/{messageId}` | Changes (`body`) or cancels (`cancel`) a queued message, or sends it now into the running turn (`expectedTurnId`). |
| `approvals.list` | any | `GET /api/v1/approvals` | Requests waiting for a decision. |
| `approvals.resolve` | signed | `POST /api/v1/approvals/{approvalId}/resolve` | Answers one (below). |
| `events.checkpoint` | any | `GET /api/v1/sync/checkpoint` | The current event cursor. |
| `events.subscribe` | any | — | Streams host events from a cursor. |
| `events.unsubscribe` | any | — | Ends a subscription. |
| `http.request` | sealed device | — | One of the device's own HTTP API calls (`method`, `path`, `body`), answered with `status`, `errorCode` and the base64 `body` whatever the status; `compact` and `responseCompression` as above. Only inside `/api/v1/rpc/sealed`; not sockets, pairing claims or offers, or MCP. A paired device's session renewal (`/api/v1/pairing/session` and its `refresh-challenge`) is allowed. |
| `terminal.attach` | sealed device | — | Retired: listed by `initialize` (the recorded contract) and answers `404` "Not found."; terminals are T3's (see [Terminals](#terminals)). |
| `terminal.input` | sealed device | — | Retired: listed by `initialize` (the recorded contract) and answers `404` "Not found."; terminals are T3's (see [Terminals](#terminals)). |
| `terminal.resize` | sealed device | — | Retired: listed by `initialize` (the recorded contract) and answers `404` "Not found."; terminals are T3's (see [Terminals](#terminals)). |
| `terminal.ack` | sealed device | — | Retired: listed by `initialize` (the recorded contract) and answers `404` "Not found."; terminals are T3's (see [Terminals](#terminals)). |
| `terminal.detach` | sealed device | — | Retired: listed by `initialize` (the recorded contract) and answers `404` "Not found."; terminals are T3's (see [Terminals](#terminals)). |

A thread's ID in `threads.read` and `threads.send` is its `conversationId` from
`threads.list` or `projects.list`. Uploads, steering a running turn directly,
interrupting, settings and the other routes of the HTTP API are not RPC methods
yet; see the migration plan below.

### Sending: idempotency

`threads.notifications` takes `{ "threadId": "<conversationId>" }`.
`threads.setNotifications` adds `"notificationLevel": "default" | "follow" | "mute"`.
Both return `{ "notificationLevel": "..." }`; the HTTP PUT body contains only
`notificationLevel`. Unknown chats return 404; unknown levels or
extra fields are rejected (HTTP 422 / RPC invalid params). The authenticated
owner or a paired device can read/write; choices survive host restarts.

`default` preserves today's finished, failed, question and approval pushes.
`follow` also delivers child-task finished pushes to the verified parent chat
(default already delivers parent completions, failures and requests for input).
`mute` suppresses all pushes routed to the chat, including queued retries, and
excludes its work/questions/approvals from the Live Activity rows this Mac reports. It does not
resolve, delete or hide in-app approvals/questions. Muting a chat while the card
shows it drops that chat's row once. Pushes skipped or cancelled while muted
are not replayed on unmute; the in-app list is the record. Foreground suppression,
expiry, verified ownership and device revocation still apply to Follow.

`threads.send` takes `threadId`, `body`, and `idempotencyKey`, a UUID the client
makes once per message and reuses for every retry of that message (after a
timeout, a dropped connection or a restart). The host keys the message by the
sender and the key:

- the same key and body again returns the first receipt (`wonderMessageId` is the
  same) and never sends twice;
- the same key with a different body is `-32009` with
  `data.body = {"error":"idempotency_conflict"}`.

The receipt's optional `queued` is true when the message waits in the
conversation's queue (behind a running turn) rather than being sent now.

The sender is the session, never a param: a paired device sends as itself, and
the owner sends as the computer's desktop identity (`wonder-desktop`). Sends are
refused with `-32103` while the host recovers (`host.status` `execution.ready`
false); keep the draft and retry.

### Threads T3 Code has open

A Claude or Codex thread open in T3 Code on the computer (`heldBy.app` is
`"T3 Code"`) carries `heldBy.t3Code` in `/history/activity`:

- `"sends"`: the owner connected the host to T3 Code and exactly one T3 thread
  matched. A send is not queued: the host passes it to T3 Code's MCP tool
  `t3_thread_send` (`mode: "auto"`, which starts, steers or queues a turn there,
  `clientRequestId` = the message's `wonderMessageId`) and marks it `completed`;
  nothing on the computer is stopped. `heldBy.waits`, `openElsewhere`,
  `tasksOnMac` and `sendStopsMacReply` are false, also while a turn runs there.
  The thread itself stays held: rewind and review refuse it as for any thread
  running on the computer. `t3_thread_send` carries text alone: a message with
  attachments, skills or a `projectModel` other than the thread's goes the usual
  way, waiting for the thread there (and the messages after it wait behind it).
  The host saves the send's intent before calling T3 Code. When T3 Code's answer
  is lost (a timeout, a server error, a host restart mid-call) the message is
  `uncertain` and is not sent again blindly: the host reads the T3 thread (T3
  Code names the message `message:mcp:<grant>:thread-send:<clientRequestId>`;
  a queued one is matched by its text) and marks it `completed`, or, when T3
  Code never got it, queues it again to go with the same `clientRequestId`
  (which T3 Code applies once per grant).
- `"cantSend"`: as `"sends"`, but the next waiting message has what T3 Code's
  send can't carry, named in `heldBy.t3CodeLimit` (`"attachments"`, `"skills"`
  or `"model"`). It waits as with `"connect"`, and `heldBy.waits` and
  `openElsewhere` are true. Nothing fails.
- `"connect"`: T3 Code is not connected (or no longer accepts the host's sign-in).
  A send waits as for any app holding the thread; Send now takes over a Claude
  thread (`heldBy.canTakeOver`), never the codex app-server T3 Code runs.
- `"notFound"`: connected, but no single T3 thread is known to be this one (T3
  Code's tools do not name the session behind a thread; the host matches folder,
  provider and messages), or T3 Code refused the last message in the past 30
  seconds: a send waits as above. The host never makes a send, its receipt or
  `/history/activity` wait for T3 Code: the first look at the thread (or a send)
  starts a lookup in the background, bounded by a timeout, whose answer later
  calls read. A failed lookup is retried after a wait that doubles (5 seconds up
  to 5 minutes), a thread with no match after 30 seconds, and a match is looked
  up again after 5 minutes. When a lookup finds the thread, waiting messages go
  into it without another send.

Connecting is HTTP only for now (not an RPC method): `GET /api/v1/t3-code`
returns `{installed, running, reachable, state, error, expiresAt, launches}`.
`reachable: false` records a stopped app or failed connection independently of
authorization; `null` means unknown. `GET /api/v1/t3-code?refresh=true` performs
a bounded, read-only capabilities check without authorizing or sending. `state` is one of
`disconnected`, `waiting` (T3 Code's approval page is open in the computer's
browser), `connected` or `expired`; `POST /api/v1/t3-code/connect` starts T3
Code's OAuth sign-in for outside agents (registration, PKCE, a loopback redirect
to the host) and opens its approval page; `DELETE /api/v1/t3-code` forgets the
grant (kept in the login Keychain) and cancels a waiting approval. T3 Code
issues no refresh token; after its grant expires the owner connects again.

The new-chat picker explicitly requests `GET /api/v1/t3-code?catalog=true`
for `launchCatalog` (or `launchCatalogError`). `?search=<model name>` also
requests that catalog through T3's supported capabilities search. Ordinary
status reads do not call the live catalog tool; Settings refresh retains its
single bounded reachability probe. Launch validates the selected catalog
options again before creating a thread.

New threads in T3 Code are HTTP only too (`launches: true` in the status):
`POST /api/v1/projects/{id}/t3-code/threads` (`{title, message, folderId?,
planMode?}`) starts one with `t3_thread_launch` in the T3 project for the
folder and returns `{threadId}`. T3 Code has no retry key, so a lost answer
(504) is never launched again. Neither the launch nor `t3_thread_read` reports
the agent's session, so the host names no Project row for the new thread; it
shows in the Project once its agent's session does.

### Approvals

`approvals.list` returns each pending approval with its `actionNonce`.
`approvals.resolve` takes the decision and the signed action fields the HTTP route
takes (`actionNonce`, `expectedState: "pending"`, `idempotencyKey`, `issuedAtMs`
within a minute of the host's clock, `signature`). The device signs the action
transcript for `approval.resolve` with target
`/api/v1/approvals/{approvalId}/resolve`, bound to its session's CSRF token, exactly
as for HTTP. The local owner cannot resolve approvals (`-32001`), as over HTTP today.

### Terminals

A chat's terminals are T3's own: a login shell on T3's PTY in the thread's
folder, the same one Cupola for Chrome shows. A device reaches them through
[`t3.socket`](#t3-socket) with T3's requests, which the allow-list forwards
unchanged for the phone and the browser:

| What | T3 request |
|---|---|
| A thread's terminals, and changes to them | `subscribeTerminalMetadata` (stream: `snapshot`, then `upsert` and `remove`) |
| Open one | `terminal.open` (`threadId`, a `terminalId` the client chooses, `cwd`, optional `cols`, `rows`) |
| Its output | `terminal.attach` (stream: a `snapshot` with the retained `history`, then `output`, `exited`, `closed`, …) |
| Type | `terminal.write` (`data`, at most 65,536 UTF-16 units) |
| Size | `terminal.resize` (`cols`, `rows`) |
| Close (ends its processes) | `terminal.close` |

The phone is not forwarded `terminal.clear` or `terminal.observe`. The shapes
are T3's (`clients/t3/upstream/packages/contracts/src/terminal.ts`).

Until W18-PHONE-T3-RPC the host ran a second terminal stack of its own, ported
from the Rust host: `GET`/`POST /api/v1/conversations/{threadId}/terminals`,
`DELETE /api/v1/terminals/{terminalId}`, the socket
`GET /api/v1/terminals/{terminalId}/socket`, and the sealed methods
`terminal.attach`, `terminal.input`, `terminal.resize`, `terminal.ack` and
`terminal.detach` with the notifications `terminal.output`, `terminal.grid`,
`terminal.exit` and `terminal.closed`. That module is gone: the routes answer
`404`, and the five methods and four notifications are still listed by
`initialize` (the recorded contract) but each method answers `404` "Not found."
and no such notification is sent.

## Computer key names
## Computer key names

A computer-session `key` input action names one key (at most 32 characters,
case-insensitive) with a `phase` of `down`, `up` or `press` and a modifier mask
(shift 1, control 2, option 4, command 8, capslock 16). There is no Super bit:
send Win/Super as its own `down`/`up`. Every helper reads the same names; the
Mac helper is `native/computer-use` (`ControlInputTranslator.keyCode`), the
Windows and Linux helpers are `computer-helper/src/platform/{windows,linux}.rs`
(`virtual_key`, `keysym`). The Python helpers in `native/computer-use-linux` and
`native/computer-use-windows` are fallbacks that read the same table; the Linux
daemon-launched helper is the Rust one (the Python Linux helper is its
fallback, and the Python Windows helper cannot control the computer).

| Name | Mac | Windows | Linux (X11 keysym) |
| --- | --- | --- | --- |
| letters, digits, `- = [ ] \ ; ' , . / \`` | yes | yes | yes |
| `return`/`enter`, `tab`, `space`, `delete`/`backspace`, `forwarddelete`, `escape`/`esc` | yes | yes | yes |
| `left right up down home end pageup pagedown` | yes | yes | yes |
| `f1`–`f12` | yes | yes | yes |
| `f13`–`f19` | yes | yes (VK 0x7C–0x82) | `F13`–`F19` |
| `shift`, `control`/`ctrl`, `option`/`alt`, `command` | yes (`ctrl`/`alt` are aliases) | Ctrl/Alt (`command` is Ctrl) | Control/Alt (`command` is Control) |
| `rightshift`, `rightcontrol`, `rightcommand` | yes | yes | yes |
| `capslock` | yes | yes | yes |
| `win`, `super` | ignored | Windows key | `Super_L` |
| `rightoption` | Right Option | AltGr: Right Alt, with Control added | `ISO_Level3_Shift` |
| `insert` | Help key (code 114) | VK_INSERT | `Insert` |
| `printscreen` | ignored | VK_SNAPSHOT | `Print` |
| `menu` | ignored | VK_APPS | `Menu` |
| `volumeup`, `volumedown`, `mute` | NX system key | VK_VOLUME_* | `XF86AudioRaiseVolume`, `XF86AudioLowerVolume`, `XF86AudioMute` |
| `playpause`, `next`, `previous` | NX system key | VK_MEDIA_* | `XF86AudioPlay`, `XF86AudioNext`, `XF86AudioPrev` |
| `brightnessup`, `brightnessdown` | NX system key | ignored | ignored |

"Ignored" means the helper accepts the name and does nothing: that action is
skipped and the rest of the batch runs. A name outside this table, or any `f`
number above 19, is `invalid_input`. The Mac helper has no per-action error
channel yet, so an ignored key reports success.

`rightoption` on Windows presses Control only when this helper has to pair it
(no Control latched or requested); AltGr up releases that paired Control and
never a Control the sender latched. On Linux it is `ISO_Level3_Shift`, which
only changes characters on a layout with a third level; plain US layouts show
no effect.

## Events

Host events are the journal behind `/api/v1/events`: every committed change, in
one sequence per host epoch. A cursor is `{hostEpoch, sequence}`.

1. Call `events.checkpoint` and keep its `hostEpoch` and `lastSequence`.
2. Read the state you show (`projects.list`, `threads.read`, …).
3. `events.subscribe` with `after` set to that cursor. Every event committed after
   it arrives as an `event` notification, in order, then new ones as they commit.
4. After applying each event, save its `hostEpoch` and `sequence` as your cursor.
   To resume after a disconnect, subscribe again with `after` set to it.

```json
{"jsonrpc":"2.0","id":9,"method":"events.subscribe","params":{"after":{"hostEpoch":"8213…","sequence":41}}}
{"jsonrpc":"2.0","id":9,"result":{"subscriptionId":"5f0e…","cursor":{"hostEpoch":"8213…","sequence":41}}}
{"jsonrpc":"2.0","method":"event","params":{"subscriptionId":"5f0e…","event":{"hostEpoch":"8213…","sequence":42,"event":{"type":"message_state","data":{…}},…}}}
```

Without `after`, a subscription starts at the current head. The event is a
`hostEventEnvelope` (`packages/protocol/schemas/wonder-websocket-v1.json`).

**List changes.** A change to a listed row commits an `activity` event with
`category: "projection_changed"`, `state: "updated"` and `detail` naming the
row's resource and change as JSON, for example
`{"resource":"devices","change":"update"}`. Most come from the store itself;
renaming a chat (`PATCH /api/v1/project-conversations/{id}` with `title`)
commits `{"resource":"project_conversations","change":"update"}` with that
chat's `conversationId`, and renaming a Project (`PATCH /api/v1/projects/{id}`
with `name`) commits `{"resource":"projects","change":"update"}` with none.
Read the list again when one arrives; only `assistant_messages` is followed by
the event that carries its change.

**Batches.** When `initialize` lists `eventBatches`, `events.subscribe` with
`batch: true` delivers events as `events.batch` notifications instead:
`{"subscriptionId":…,"events":[…]}`, several committed events in sequence
order, the same envelopes `event` carries. Save the last one's cursor after
applying the whole batch. Without `batch`, every event is its own `event`
notification, as before.

`events.ended` with `reason: "resync"` means the cursor cannot be replayed: the
host restarted with a new epoch, or the event is older than the replay window.
Read state again from step 1. Treat an unknown `reason` the same way.

Delivery is from durable storage, so a slow client is never dropped: events wait
in the journal until it reads them. A connection has up to 8 running
subscriptions; one that ended with `events.ended` no longer counts.

## Limits

- 32 requests in flight per connection (`-32092` beyond); 256 KiB per request.
  A request just over that is answered `-32600` under a `null` ID; a WebSocket
  frame more than 1 KiB over it closes the connection (a transport limit).
  `cupola rpc` answers any oversized line itself with that `-32600` and keeps
  the session.
- The host pings the WebSocket every 15 seconds and closes it after 45 seconds
  without any frame from the client (WebSocket libraries answer pings
  automatically). `cupola rpc` handles this itself.
- A client that stops reading stops having its requests read: the host never
  waits on a full outgoing queue, and revocation or session expiry still closes
  the connection at once. Keep reading while you wait on anything else.
- The host never times out a route call; set your own timeout. Provider discovery and reconnect
  may need extra time on a cold start.

## Driving a turn from the command line: `cupola chat`

`cupola chat` is a client of these methods, for agents and scripts that test
Cupola's orchestration without the phone. It runs nothing itself: the host's
provider runs the turn, exactly as for a message from the iPhone, and the
thread shows in the Project there.

```sh
cupola chat -p "Summarize the README" --project "Overnight fixtures 2026-10-18" --json
cupola chat -p "Now the tests" --thread <conversationId> [--provider codex|claude|opencode|cursor] [--model M]
cupola chat queue --thread <conversationId>
cupola chat send-now <queuedMessageId> --thread <conversationId>
cupola chat approve|deny <approvalId>
```

1. `events.subscribe` (from the head), so no event of the turn is missed.
2. A new thread (the default; `--project` by name or ID): `projects.list`,
   `models.list` (the provider's `isDefault` model unless `--model`; the
   provider is `--provider`, else the Project's `lastFamily`, else Codex), then
   `threads.create`. An existing thread (`--thread`): `threads.send`, with
   `projectModel` when `--provider` or `--model` switches it. Each message has a
   fresh `idempotencyKey`; a send that times out is retried once with it.
3. The message is followed by its turn: the receipt's `codexTurnId`, else the
   `turnId` of the message's own `message_state`. While it waits in the queue
   (no turn yet) only its own `message_state` counts; the thread streams the
   turn ahead. Once it has a turn, every event of that turn counts and the
   turn's terminal `message_state` ends it, even when they name another
   message: a message sent into a running reply (Send now) joins that turn
   (Codex) or starts its own (Claude), and the turn's events carry the message
   that started it. Back in the queue (`accepted_by_wonder`) it has no turn
   again. `approval_opened`, `approval_resolved` and a new turn re-read
   `approvals.list`; it shows the approvals whose `params.turnId` is its turn.
4. A lost connection resubscribes with `after` set to the last event read,
   so the host replays what it missed. On `events.ended` (`resync`) it
   subscribes from now first, then reads the message with `threads.read`
   (its state, `deliveryError` and `codexTurnId`), so an end that committed
   in between is never missed, and says that some of the reply may be
   missing. A call that has to open a new connection (the old one closed)
   ends the subscription, so the CLI resumes after its cursor on the new one
   and reads `approvals.list` again. It retries while the host restarts.
   `--timeout` bounds every call while following: a host that stops
   answering ends the command at `--timeout` with `end` `timedOut` (75).

`--json` prints one object per line: `sent` (`threadId`, `messageId`,
`created`, `queued`), `text` (a piece of the reply), `message` (a complete
agent message), `tool` (`category`: `command`, `fileChange`, `tool`, `plan`,
`reasoning`; `state`; `detail`), `approval` (`approvalId`, `kind`, `summary`,
`decisions`), `approvalResolved`, `state` (delivery state), `notice`, and last
`end` (`status`, `exitCode`, `detail`). Exit status: 0 completed, 1 failed, 2
usage, 3 interrupted, 69 unavailable, 75 `--timeout` passed while the turn
still runs.

`send-now` is the iPhone's "Send now": `threads.queue` for the message's
revision, `threads.read` for the running turn, then `queue.edit` with
`expectedTurnId`. `approve` and `deny` call `approvals.resolve`; the host
answers the local owner `-32001` because an approval needs a paired device's
signature ([Approvals](#approvals)), so they exit 69 and say to answer on the iPhone. Approvals
still show in the stream with their IDs.

## Changing the protocol

1. Add or change the types and the method table in
   `clients/t3/cupola/modules/rpc-core/src/protocol.ts`. A method names exactly one existing
   route; put new behavior in the route, not here.
2. Add the method's row above and its case in
   `clients/t3/cupola/modules/rpc-core/test/protocol.test.ts` (the test checks both).
3. Keep changes additive within version 1.

## Phase 2: the iOS app on Cupola RPC (plan)

Today the iOS app (`apps/native` WonderPairing and `apps/ios`) calls about 90
distinct HTTP routes and keeps `/api/v1/events` open. Moving it onto Cupola RPC
gives it one authenticated socket for calls and events, one error model and one
schema, and lets the HTTP surface shrink to pairing, uploads and media.

**What stays HTTP.** Pairing before a session exists (`/api/v1/pairing/claim`,
`/code`, `/session`, `/session/refresh-challenge`), file upload and download
(`/conversations/{id}/files…`, `/workspace/media`, `/workspace/file`), the
dev-preview proxy, computer-session sockets and WebRTC signaling,
diagnostics batches, `/healthz` and `/readyz`. These carry bytes or run before
authentication, and do not fit JSON-RPC well.

**Order.** Each step adds methods (thin, as in phase 1), switches the app's calls
for one area behind a capability check on `initialize`'s `methods`, and keeps the
HTTP routes:

1. Session and events: open `/api/v1/rpc` with `auth.challenge` and
   `initialize`; replace `/api/v1/events` and `/sync/checkpoint` with
   `events.subscribe` / `events.checkpoint`, with batching (`batch: true`,
   `events.batch`) to match today's coalesced frames.
2. Chats: `projects.list`, `threads.list`, `threads.attach`, `threads.read`,
   `threads.send`, `threads.create`, `threads.queue`, `queue.edit` (exist); add
   `threads.update` (`PATCH /project-conversations/{id}`), `threads.detail`,
   `threads.fork`, `threads.steer` (`/turns/{id}/steer`), `threads.interrupt`,
   `threads.retry` (`/messages/{id}/retry`), `threads.activity`
   (`/history/activity`), `threads.refresh`, `threads.archived`, `threads.goal`,
   `queue.reorder`, `questions.list`/`answer`,
   `threads.rewind`, `search`.
3. Approvals and attention: `approvals.list`/`resolve` (exist); push
   (`push.config`, `push.register`, `push.revoke`, `push.presence`,
   `push.route`, `liveActivity.register`).
4. Settings and providers: `providers.*` (exist) plus `providers.reconnect`,
   account usage, `settings.*` (default models, thread tools, chat detail, custom
   instructions, file restore, Cupola skills), `agentOptions`, `host.name`/
   `rename`, `voice.*`, `connectedApps.list`, automations (`automations.*`).
5. Workspace reads: `workspace.roots`, `directory`, `search`, git status,
   summary, changes, diff, repositories and repository actions, pull requests,
   subagents and transcripts, composer commands, skills.
6. Devices: `devices.list`, `devices.revoke` (signed), `devices.rename` (signed),
   `workspace.reset` (signed).

**Compatibility window.** The host keeps every HTTP route the app uses until the
last TestFlight build that uses it has expired (90 days after its upload) and the
owner agrees to remove it. The app falls back to HTTP for any method a host does not
list, so a new app works with an older host and the reverse. The HTTP authority and
the RPC schema share result definitions, so the fixtures in
`packages/protocol/fixtures` keep testing both. Removing a route follows AGENTS.md:
the route, its tests, smoke checks and inventory entries together.

Added provider accounts are no longer supported. `providers.list` keeps the
computer's own sign-in status available to paired phones, and
`GET /api/v1/account/usage?agentFamily=codex` (or `claude`) keeps its usage.
The capability fields `accounts` and `accountSignInOnPhone` remain `false` for
older clients. New-thread `accountId`, when sent, must be `"default"`.
Legacy added-account threads retain their original identities and saved history,
open read-only with an explanation, and cannot continue under the computer's
sign-in. The old provider homes are left on disk.


## Account usage

`GET /api/v1/account/usage?agentFamily=codex|claude` answers the computer's own
sign-in: `{"agentFamily", "accountKey", "accountLabel", "checkedAtMs",
"additionalUsageAvailable", "planType", "windows": [Window]}` with
`Window = {"id", "label", "usedPercent", "remainingPercent",
"windowDurationMins"?, "resetsAt"?}`, all percent limits. Claude adds, only when
it applies (older clients ignore both):

- `spend: [Spend]` when the account reports extra usage (subscription overage,
  or an enterprise/team spend limit): `Spend = {"id": "monthly_spend", "label":
  "Monthly spend", "format": "currency", "currency": "USD", "usedAmount",
  "limitAmount"?, "usedPercent"?, "remainingPercent"?, "resetsAt"?}`. Amounts are
  major units (Claude reports cents; the runtime converts). No `limitAmount`
  means no limit. A capped account still shows its spend after the cap turns
  extra usage off; an account that never enabled it has no `spend`. Spend is
  never in `windows`, so a full spend cap is not read as an exhausted plan
  window. A spend-only account answers `windows: []` with `spend`.
- `billing: "apiKey"` with `windows: []` when Claude is signed in with an API
  key. Plan limits do not apply and API spending needs an admin key, which
  Cupola never asks for or stores.

On the TypeScript host (2026-11-28) the windows are the ones each provider's own
harness gave T3 (its provider `usageLimits`): a provider whose harness offers none
answers 501, one signed out, not installed or whose check failed answers 503.
Without `agentFamily` the host answers every installed, enabled provider at once:
`{"checkedAtMs", "providers": [Provider]}` with `Provider = {"instanceId",
"driver", "agentFamily" (null for T3's other agents), "name", "available",
"unavailableReason" ("unsupported" | "probeFailed" | "signedOut" |
null), "message"?, "accountLabel", "checkedAtMs", "windows": [Window]}`, each
`Window` adding T3's `kind` ("session" | "weekly" | "monthly" | "other") and
`modelIds`? for a model-scoped limit. An unavailable provider is listed, never
shown as zero. Claude's model-scoped weekly window is `seven_day_<model>` (for
example `seven_day_fable`), as T3 names it.

On the retired Rust host, `opencode` and `cursor` answer 503 with a sentence. Cursor Agent shows account
usage only in its interactive `/usage` view; `agent status`/`about --format
json` and its ACP session do not return it, and Cupola never reuses Cursor's
sign-in token for Cursor's private APIs.

## Computer dock

`GET /api/v1/computer/dock` (owner device) feeds the phone's "Windows & apps"
menu: `{"available": Bool, "pinned": [App], "recent": [App]}` with
`App = {"id", "name", "running", "iconURL"?}`. At most 24 pinned and 8 recent (a Linux or Windows helper lists installed apps in `pinned`, up to 64);
an app is listed once, pinned before recent. `iconURL` (relative, present only
when the computer has an icon) is `GET /api/v1/computer/apps/icon?id=…`, whose
answer is `{"iconPNG": base64}`, a 64 px PNG of at most 32 KB. `available` is
false when the computer has no dock to read (for example no display).
`POST /api/v1/computer/sessions/{id}/apps/open` with `{"bundleId": id, …}` opens
or brings forward any listed app and needs the same control lease as before.

| Computer | Pinned | Recent | App `id` |
|---|---|---|---|
| Mac | `com.apple.dock` `persistent-apps` | Running Dock apps, then `recent-apps` if `show-recents` is on | Bundle identifier |
| Linux | Installed GUI apps, running first then alphabetical: `.desktop` entries from `XDG_DATA_HOME`, `XDG_DATA_DIRS`, Flatpak and Snap, minus `NoDisplay`/`Hidden`, non-`Application` and `OnlyShowIn`/`NotShowIn` mismatches for `XDG_CURRENT_DESKTOP`. No desktop pins are read (they do not exist on XFCE, Cinnamon, MATE, i3 or Wayland compositors) | Open windows whose app has no desktop entry, most recently used first; excluded desktop entries stay absent even while running | Desktop file ID; a running app with no desktop file uses its `WM_CLASS` and cannot be opened from the dock |
| Windows | Taskbar `.lnk` pins resolved with `IShellLink`; Store (UWP) pins are skipped | Programs with windows open now, including minimized windows, in the window list’s front-to-back order | `pin-<SHA-256 of shortcut stem>` (pins), `exe-<SHA-256 of lowercase executable name>` (running only) |

Linux and Windows are answered by the computer helper (`--dock`, one JSON line)
and opened by `--launch-app ID`; Windows focuses an existing window or opens
the original pinned shortcut (preserving arguments and working directory) from
the helper process, never the input owner. Windows one-shot dock commands do not
start an input owner. A locked, secure, or noninteractive Windows desktop answers
`available: false`; launch/focus is refused there. Icons from the helper are
re-encoded by the host, so only valid PNGs reach the phone. Linux icons are PNG files from the
icon theme (vector-only icons have none); Windows icons are the shell's.

## Resumable conversation attachments

The existing `POST /api/v1/conversations/{conversationId}/files` remains the
single-shot path for images and small files (8 MiB decoded, 12 MiB request).
Large videos use the following authenticated HTTP routes, also available through
the sealed channel's `http.request`. Uploads never send a model message.

1. `POST .../files/uploads` with `{clientUploadId, name, mimeType, byteSize,
   sha256}`. The client generates and retains the UUID with its draft and computes
   the SHA-256 over the entire original file. Repeating the same request resumes
   it; reusing the identity with different metadata returns 409.
2. `PATCH .../files/uploads/{uploadId}` with `{offset, contentBase64}`. Use
   `offset = receivedBytes` and at most `maxChunkBytes` (4 MiB) decoded per chunk;
   sealed requests use at most 128 KiB. Each successful response reports the
   durable `receivedBytes`, `totalBytes`, `expiresAt` (Unix milliseconds), and
   `state: "uploading"`. Advance UI byte progress only after that receipt.
3. After any interruption or lost response, `GET` the same upload URL. The host
   persists the acknowledged prefix across restarts, trims an unacknowledged
   write before appending, and accepts exact retries wholly within that prefix.
   Gaps, overlapping suffixes and differing retries return 409; fetch progress
   and resume from the returned byte offset. GET does not extend the deadline.
4. `POST .../files/uploads/{uploadId}/complete` after all bytes arrive. The host
   streams SHA-256 and MIME checks, atomically publishes a complete ordinary
   conversation attachment, and returns `state: "complete"` with `file` in the
   existing conversation-file shape. Its ID goes into `attachmentIds` when the
   owner sends. Retrying completion or creation after a lost receipt returns the
   same file. No partial attachment is listed or sent.
5. `DELETE .../files/uploads/{uploadId}` cancels immediately and removes staging
   bytes. Stop local chunk work before cancelling; requests serialize by upload
   identity, so an in-flight chunk cannot recreate a cancelled session. Cancellation
   is idempotent. A small cancellation marker lasts 24 hours so a delayed create
   retry cannot resurrect the session; an explicit new attachment uses a new UUID.
   A completed upload returns 409 here; remove that draft attachment
   with `DELETE .../files/{fileId}`, which still protects sent files.

Videos have an explicit **1 GiB (1,073,741,824 byte)** limit, inclusive. This
allows about 28.6 Mb/s for a five-minute recording; actual screen-recording sizes
vary with codec and content. Images and other files retain the 8 MiB limit. A
larger declaration is refused before bytes are stored, with HTTP 413 and a plain
message naming the limit. At most four sessions per conversation may be active.
Each accepted chunk renews a 24-hour idle deadline. A startup sweep and a
one-minute background sweep remove expired session metadata and partial files,
including interrupted assembly; while the host is stopped, cleanup occurs when
it next starts. Cancellation removes them immediately. Staging is private,
contained within the existing owned Project media storage, separate from complete
attachment records; no new database table or migration is needed.

Begin refuses unsupported video MIME types with 415 before creating a session.
Accepted video types are MP4, QuickTime MOV, M4V, 3GPP/3GPP2, WebM, Matroska and AVI.
Completion refuses a SHA-256 mismatch with 422 and a MIME/container mismatch with
415, removing partial bytes in both cases. MP4/M4V, 3GP and QuickTime MOV require a
matching `ftyp` box and brands (HEIF/AVIF still images cannot masquerade as video).
The complete `ftyp` box is checked in bounded memory, including extended sizes
and compatible brands past 4 KiB. ISO3 and 3GP brands are recognized.
WebM/Matroska require their EBML document type, and AVI requires its RIFF signature.
Unrecognized `video/*` container types are refused with a plain format message.
The small-file endpoint applies the same video signature checks.

Chunk writes and assembly hold only their upload identity guard during bulk I/O.
The media reset fence covers short metadata/publication steps; a reset generation
check prevents a stale writer from publishing after a workspace reset. Staging
and final attachment files are created owner-only (0600 on Unix).

There is **no video processing**: no duration inspection, thumbnail extraction,
keyframes, transcript or transcoding. Video stays a file for the agent's own
tools. The daemon streams a verified private copy into its existing sent-file
storage. Codex and Claude receive the existing “Attached file … is available at
…” text path note; ACP receives the existing `localFile` with path, MIME, size and
SHA-256, verifies it in bounded memory, and gives its provider a text path note.
The large file never becomes an inline provider blob, and does not require ACP
embedded-context support. Provider slash-command attachment restrictions remain.
T3 Code's existing signed attachment upload streams the verified private snapshot
from an open file descriptor. Its own existing 50 MiB file limit still determines
whether T3 Code can carry a send; larger files keep the existing attachment-limit
notice/wait behavior while T3 Code owns the thread. They are never buffered for T3.

Private video snapshots use `.wonder/sent/<fileId>.<sendId>/<name>`, preserving
the checked bytes separately from the stored original. Every send still makes a
copy. They stay while their source record exists; after the record is removed,
the existing age-protected media orphan report/prune reclaims the copies too.
Workspace reset removes them immediately along with the conversation's media.
This cleanup is explicit orphan pruning or reset, not an automatic per-turn purge.
Older random-named send folders remain until workspace reset because their
source-record ownership cannot be reconstructed safely.
The phone UI, picker, progress controls and retry/cancel wiring belong to
W3-VIDEO-I; host contracts do not prove that phone flow.

## T3 socket

The host serves this section by default (`clients/t3/cupola/modules/t3-socket`); starting it with
`CUPOLA_T3_SOCKET=0` turns it off. Then the `t3.*` methods are unknown (`-32601`),
`t3Socket` is absent, the `/api/v1/t3/` paths below answer `-32004` as any path the channel does
not serve, and nothing else on this page changes.

`t3.socket` carries T3 Code's own protocol (Effect RPC as JSON, the WebSocket
`/ws?orchestrationProtocol=2` of the T3 server fork the host runs on
`127.0.0.1`) through the sealed channel. Unlike the experimental relay above it
is not a pipe: the host parses every frame the client sends and forwards only
what this section allows for the device's kind, as every other method here is
"never a generic forwarder". Frames from T3 come back unread. The host dials T3
with a T3 session it holds for this device (T3-AUTH), so the device never holds
a T3 credential and T3 still checks its own scopes on every request.

**Who.** A paired device on `/api/v1/rpc/sealed` after `initialize`. The owner
(`cupola rpc`) and the plaintext socket are refused (`-32003`). The host picks
the table from the device's `kind` in its own records (as `devices.list`
shows it): `phone` and `tablet` use the phone table, `browser` the browser
table. The kind comes from the model the device sent when it paired, which the
owner saw when confirming; a client never names its kind.

### Capability

The host lists `t3.open`, `t3.send` and `t3.close` in `initialize`'s `methods`,
`t3.frame` and `t3.closed` in its notifications, and adds `t3Socket` to
`capabilities`, next to `eventBatches` and `historyCompression`:

```json
"t3Socket": {"orchestrationProtocol": 2, "deviceKind": "phone",
             "maxInboundFrameBytes": 262144, "maxOutboundFrameBytes": 16777216, "maxSockets": 4}
```

`deviceKind` names the table this connection gets (`phone` or `browser`). The
host advertises `t3Socket` while it serves the feature, also while the T3
server is starting or restarting; `t3.open` then answers `-32103`.

### Methods and notifications

| Method | Params | Result |
|---|---|---|
| `t3.open` | `{}` | `{"id":"t3s_…"}` once T3 accepted the WebSocket upgrade (10 s limit, else `-32103`). The host chooses the path; there is no path param |
| `t3.send` | `{"id", "frame", "more"?}`: `frame` is the text of one Effect RPC message, or a part of one with `more: true` on every part but the last | `{}` once the frame is written to T3's socket (or, for a part, held); an error when the frame is refused (below), in which case nothing of it reaches T3 and the socket stays open |
| `t3.close` | `{"id"}` | `{}` after the host closed T3's socket (code 1000). No notification for that `id` follows the answer |

| Notification | Params |
|---|---|
| `t3.frame` | `{"id", "frame", "more"}`: one T3 message, or a part of one. Parts are at most 384 KiB of UTF-8 text, split only between characters; join them until `more` is false |
| `t3.closed` | `{"id", "code", "reason"}`: T3's socket ended without `t3.close`. `code` is T3's close code, `1006` when the connection dropped (the T3 server exited or is restarting), `1009` with reason `frame_too_large` when T3 sent a frame over 16 MiB, `1012` when the host restarts the T3 server on purpose (an update). It is the socket's last notification |

### Frames the client sends

T3's messages are JSON objects with a `_tag`. The host reads each assembled
frame and accepts only:

- `{"_tag":"Request","id","tag","payload","headers"}` with optional `traceId`,
  `spanId` and `sampled`: `id` is a string, `tag` a string, `headers` an array
  of `[name, value]` string pairs. Any other key, a missing one or another type
  is `malformed_frame`. `tag` must be in the device kind's table; for
  `orchestration.dispatchCommand` the payload's `type` must be in that kind's
  command list. The host does not check payloads otherwise; T3 does.
- `Ack`, `Interrupt`, `Ping` and `Eof`, forwarded byte for byte.

Every other `_tag` (for example `Chunk`) is `frame_not_allowed`. The host
forwards a Request with `headers: []`: it reads `x-cupola-approval` (below) and
drops every header the client sent, which T3's own clients never set. A
Request without headers is forwarded byte for byte; one with headers is
re-serialized without them (key order and spacing may differ). The host never
makes up T3 frames: T3's answers, including its typed failures, are T3's own
frames (`Chunk`, `Exit`, `Pong`, …), passed through. Request ids are
T3's: each `t3.open` is its own T3 connection, so ids from different sockets
never meet.

### The allow-list

Every tag and command type below exists in T3's contracts at `24e77473`, the
version `clients/chrome/upstream` imports byte for byte
(`packages/contracts/src/rpc.ts` `WS_METHODS`, `orchestrationV2.ts`
`ORCHESTRATION_V2_WS_METHODS` and `OrchestrationV2Command`); the locations are
in those files under `clients/chrome/upstream/packages/contracts/src/`. The
machine-readable tables are
[`tests/fixtures/t3-socket/allow-list.json`](tests/fixtures/t3-socket/allow-list.json);
`check.py` beside it fails when a name is missing from the contracts.

**Phone (and tablet): 64 tags.** The plan's "Source after" column (T3-BACKEND.md
2.2). Its `vcs.*` and `pullRequests.*` are narrowed to what the phone does
today (commit, push, pull, open a pull request, merge and auto-merge in
`GitActions.swift`; a thread's pull requests with checks in `PullRequests.swift`),
without worktrees or the pull request workbench, which get no phone UI at 12-01
(2.1). PHONE-ALLOWLIST (2026-11-17) added what the phone needs to keep its
features on T3's own requests (plans/desktop-client/research/t3-mobile-gaps.md):
saved attachments, adding and editing Projects with a folder picker, provider
sign-in and install for Settings > Providers (PS-PROVIDERS), ACP registry
agents, the mode chips, and starting or resuming queued runs. PH-T3-DIFFS
(2026-11-18) added the read-only diffs and branch review view: a turn's and a
chat's diff and the review requests (no staging or committing).
PHONE-PROVIDER-UPDATE (2026-11-19) added `server.updateProvider` for a provider
page's Update: the host forwards it as it is, and T3 applies its own guards (a
provider with no one-click update fails with `ServerProviderUpdateError`, a
session without the providers scope with `EnvironmentAuthorizationError`); the
phone offers Update only where T3's web app does (enabled, behind the newest
version, `canUpdate` with an `updateCommand`, and the newest version not marked
broken or unsupported). W18-HOST-P0 (2026-11-22) added the model picker:
`server.refreshProviders` and the command types `thread.model-selection.set`
and `provider.switch` (the phone's model change was refused with 403). Everything the
browser is refused by design below (T3's cloud relay, peer links, guest links,
self-update, OTLP export, Playwright preview) the phone is refused too.

| Area | Tags | Contracts |
|---|---|---|
| Chats list | `orchestration.subscribeShell`, `orchestration.getOlderSettledThreads`, `orchestration.getArchivedShellSnapshot` | `orchestrationV2.ts:3630-3643` |
| Open chat | `orchestration.subscribeThread`, `orchestration.getTurnItem` | `orchestrationV2.ts:3641-3644` |
| Writes | `orchestration.dispatchCommand` (command types below) | `orchestrationV2.ts:3624` |
| New chat, models | `subscribeServerConfig`, `server.getConfig`, `server.refreshProviders` | `rpc.ts:535-670` |
| Secrets | `secrets.answerRequest` | `rpc.ts:557` |
| Fork, rewind, subagents | `orchestration.getThreadFamily` | `orchestrationV2.ts:3631` |
| Search | `orchestration.searchThreads`, `orchestration.searchThread` | `orchestrationV2.ts:3627-3628` |
| Attachments, tool output | `attachments.createUploadUrl`, `assets.createUrl`, `assets.persistChatAttachments`, `orchestration.subscribeCommandOutput` | `rpc.ts:433-435`; `orchestrationV2.ts:3645` |
| Git, pull requests | `vcs.refreshStatus`, `vcs.listRefs`, `vcs.pull`, `git.runStackedAction`, `pullRequests.list`, `pullRequests.linkedThreads`, `pullRequests.detail`, `pullRequests.checks`, `pullRequests.runAction` | `rpc.ts:460-584` |
| Workspace files | `projects.readFile`, `projects.searchEntries`, `projects.listEntries` | `rpc.ts:416-420` |
| Diffs and review | `orchestration.getTurnDiff`, `orchestration.getFullThreadDiff`, `review.getBranchCommits`, `review.getDiffPreview`, `review.getDiffFileContents` | `orchestrationV2.ts:3619-3620`; `rpc.ts:473-475` |
| Projects | `projects.mutate`, `filesystem.browse`, `projectClone.start`, `projectClone.cancel`, `projectClone.retry`, `subscribeProjectClones` | `rpc.ts:497-730` |
| New chat in a worktree | `orchestration.launchThread` | `orchestrationV2.ts:4119` |
| Automations | `scheduledTasks.subscribe`, `scheduledTasks.upsert`, `scheduledTasks.setEnabled`, `scheduledTasks.delete`, `scheduledTasks.runNow` | `rpc.ts:551-555` |
| Settings, usage | `server.updateSettings`, `server.getUsageSummary` | `rpc.ts:524-548` |
| Provider sign-in | `provider.auth.start`, `provider.auth.subscribe`, `provider.auth.respond`, `provider.auth.complete`, `provider.auth.cancel`, `provider.auth.logout`, `provider.auth.removeMethod` | `rpc.ts:444-454` |
| Provider install | `provider.install.start`, `provider.install.subscribe`, `provider.install.cancel`, `provider.install.remove` | `rpc.ts:455-458` |
| Provider update | `server.updateProvider` | `rpc.ts:510` |
| ACP agents | `server.searchAcpRegistry`, `server.prepareAcpRegistryAgent`, `server.uninstallAcpRegistryManagedBinary` | `rpc.ts:526-528` |
| Terminal | `subscribeTerminalMetadata`, `terminal.open`, `terminal.attach`, `terminal.write`, `terminal.resize`, `terminal.close` | `rpc.ts:505-666` |

Phone command types (27, `orchestrationV2.ts:3138-3645`): `message.dispatch`,
`queued-run.edit`, `queued-run.reorder`, `queued-run.cancel`,
`queued-run.start`, `queue.resume`, `queued-message.promote-to-steer`, `run.interrupt`, `thread.create`,
`runtime-request.respond` (signed), `thread.fork`, `checkpoint.rollback`,
`subagent.stop`, `thread.metadata.update`, `thread.pin`, `thread.unpin`,
`thread.archive`, `thread.unarchive`, `thread.delete`, `thread.visit`,
`thread.mark-unread`, and the composer's mode chips `thread.runtime-mode.set`
(`approval-required`, `auto-accept-edits`, `auto`, `full-access`) and
`thread.interaction-mode.set` (`default`, `plan`), and the model picker's
`thread.model-selection.set` (another model of the chat's provider) and
`provider.switch` (another provider), and the Settled shelf's
`thread.settle` and `thread.unsettle`.

**Browser: 196 tags.** What T3's web app calls (`apps/web/src` and
`packages/client-runtime/src` name 217 of T3's 218 tags), plus
`sourceControl.cloneRepository`, which T3's own client permission table
grants and its clone flows may reach, minus what the fork removes (the next
table). The browser is on the same computer as the host, so the welcome
screen's history import (`agentSessions.*`), cloning and ACP agent installs
(`server.getNpmRelease`, which reads the npm registry) reach T3.
`clients/t3/cupola/modules/t3-socket/test/webCalls.test.ts` fails, naming the
tag and the file, when an upstream pull makes the web app call a tag that is
neither allowed nor in the next table.

| Group | Tags | Contracts |
|---|---|---|
| agentSessions | `agentSessions.import`, `agentSessions.scan` | `rpc.ts:431-432` |
| assets | `assets.createUrl`, `assets.persistChatAttachments` | `rpc.ts:433-434` |
| attachments | `attachments.createUploadUrl`, `attachments.delete` | `rpc.ts:435-436` |
| device | `device.action`, `device.close`, `device.configure`, `device.detail`, `device.easAccount`, `device.list`, `device.open`, `device.shutdown`, `device.simlockIdentity`, `device.testHost` | `rpc.ts:495-504` |
| filesystem | `filesystem.browse`, `filesystem.getMetadata` | `rpc.ts:429-430` |
| git | `git.preparePullRequestThread`, `git.resolvePullRequest`, `git.runStackedAction` | `rpc.ts:469-471` |
| mcpApps | `mcpApps.callTool`, `mcpApps.readResource`, `mcpApps.toolInfo`, `mcpApps.updateModelContext` | `rpc.ts:438-441` |
| orchestration | all 23 `ORCHESTRATION_V2_WS_METHODS`: `orchestration.dispatchCommand`, `forceStopThread`, `getArchivedShellSnapshot`, `getFullThreadDiff`, `getNativeChildWork`, `getOlderSettledThreads`, `getThreadFamily`, `getThreadLinkMetadata`, `getThreadProjection`, `getThreadTitles`, `getTurnDiff`, `getTurnItem`, `getWorkflowScript`, `getWorktreeThreadIds`, `launchThread`, `searchThread`, `searchThreadStream`, `searchThreads`, `stopWorkflow`, `subscribeCommandOutput`, `subscribePromptSuggestion`, `subscribeShell`, `subscribeThread` (each `orchestration.`-prefixed) | `orchestrationV2.ts:3624-3646` |
| projectClone | `projectClone.cancel`, `projectClone.retry`, `projectClone.start` | `rpc.ts:609-611` |
| projects | `projects.createFromThread`, `projects.createNew`, `projects.ensureScratch`, `projects.listEntries`, `projects.listIgnoredFiles`, `projects.mutate`, `projects.readFile`, `projects.searchContents`, `projects.searchEntries`, `projects.writeFile` | `rpc.ts:416-425` |
| provider | `provider.auth.cancel`, `provider.auth.complete`, `provider.auth.logout`, `provider.auth.removeMethod`, `provider.auth.respond`, `provider.auth.start`, `provider.auth.subscribe`, `provider.chatgpt.handoff.subscribe`, `provider.chatgpt.import-profile`, `provider.chatgpt.reconnect-profile`, `provider.consumeResetCredit`, `provider.install.cancel`, `provider.install.remove`, `provider.install.start`, `provider.install.subscribe`, `provider.uploadFeedback` | `rpc.ts:443-458` |
| pullRequests | all 34 `pullRequests.*` tags | `rpc.ts:565-598` |
| review | `review.getBranchCommits`, `review.getDiffFileContents`, `review.getDiffPreview` | `rpc.ts:473-475` |
| scheduledTasks | all 8 `scheduledTasks.*` tags | `rpc.ts:551-560` |
| secrets | `secrets.answerRequest` | `rpc.ts:557` |
| server | `server.acceptAcpRegistryUrlAuth`, `server.deleteAcpRegistrySession`, `server.disableAcpRegistryProvider`, `server.discoverSourceControl`, `server.getConfig`, `server.getDatabaseStorage`, `server.getHostResources`, `server.getNpmRelease`, `server.getProcessDiagnostics`, `server.getProcessResourceHistory`, `server.getResourceTelemetryHistory`, `server.getStorageCleanupReport`, `server.getTraceDiagnostics`, `server.getUsageSummary`, `server.importAcpRegistrySession`, `server.listAcpRegistryProviders`, `server.listAcpRegistrySessions`, `server.listTextGeneratorModels`, `server.logoutAcpRegistry`, `server.prepareAcpRegistryAgent`, `server.prepareTriage`, `server.probe`, `server.reclaimDatabaseSpace`, `server.refreshProviders`, `server.refreshUsageRates`, `server.removeKeybinding`, `server.reportClientActivity`, `server.retryResourceTelemetry`, `server.runStorageCleanup`, `server.searchAcpRegistry`, `server.setAcpRegistryProvider`, `server.signalProcess`, `server.uninstallAcpRegistryManagedBinary`, `server.updateProvider`, `server.updateSettings`, `server.upsertKeybinding` | `rpc.ts:506-549` |
| shell | `shell.openInEditor` | `rpc.ts:427` |
| sourceControl | `sourceControl.appAccess`, `sourceControl.cloneRepository`, `sourceControl.lookupRepository`, `sourceControl.publishRepository`, `sourceControl.signInCancel`, `sourceControl.signInStart`, `sourceControl.signInWait`, `sourceControl.star`, `sourceControl.starred` | `rpc.ts:600-608` |
| subscriptions | `subscribeAuthAccess`, `subscribeDeviceState`, `subscribeProjectClones`, `subscribeResourceTelemetry`, `subscribeServerConfig`, `subscribeServerLifecycle`, `subscribeTerminalMetadata`, `subscribeVcsBranch`, `subscribeVcsStatus`, `subscribeWorktreeSetup` | `rpc.ts:612-626` |
| terminal | `terminal.attach`, `terminal.clear`, `terminal.close`, `terminal.observe`, `terminal.open`, `terminal.resize`, `terminal.write` | `rpc.ts:477-483` |
| vcs | all 9 `vcs.*` tags | `rpc.ts:460-616` |
| worktreeSetup | `worktreeSetup.cancel` | `rpc.ts:618` |

Browser command types (39, `orchestrationV2.ts:2936-3359`): the ones T3's
client builds in `packages/client-runtime/src/operations/commands.ts`, without
the two guest-link commands: `checkpoint.rollback`, `message.dispatch`,
`prepared-run.retry`, `provider-session.detach`, `queue.resume`,
`queued-message.promote-to-steer`, `queued-run.cancel`, `queued-run.edit`,
`queued-run.start`, `run.interrupt`, `runtime-request.respond` (signed),
`subagent.stop`, `thread.active.reorder`, `thread.archive`,
`thread.auto-settle.set`, `thread.create`, `thread.delete`, `thread.fork`,
`thread.interaction-mode.set`, `thread.mark-unread`, `thread.merge_back`,
`thread.metadata.update`, `thread.model-selection.set`, `thread.pin`,
`thread.pin.reorder`, `thread.pull-request.link`, `thread.pull-request.unlink`,
`thread.pull-request.watch`, `thread.runtime-mode.set`, `thread.settle`,
`thread.snooze`, `thread.stop`, `thread.unarchive`, `thread.unpin`,
`thread.unsettle`, `thread.unsnooze`, `thread.user-input.dismiss`,
`thread.visit`, `thread.worktree.move`.

**Refused to the browser although T3's web app calls them** (22 tags, 2
command types). The fork's tab hides what they back.

| Tags or command types | Why |
|---|---|
| `cloud.getRelayClientStatus`, `cloud.installRelayClient` | T3 Connect's relay, removed (T3-STRIP) |
| `guestShare.create`; commands `thread.guest-share.close`, `thread.guest-message.dismiss` | Guest links, removed (T3-STRIP) |
| `peerLinks.list`, `peerLinks.link`, `peerLinks.unlink`, `peerLinks.answerRequest` | Peer links, removed (T3-STRIP) |
| `server.updateServer`, `server.updateServerWithProgress`, `server.commitDesktopUpdate` | Self-update, removed: Cupola Host updates the fork |
| `server.checkOtlpEndpoint` | OTLP export, removed (T3-STRIP) |
| the 9 `preview.*` tags, `subscribePreviewEvents`, `subscribeDiscoveredLocalServers` | The Playwright preview, removed (T3-STRIP) |

Every other dispatch command type is refused to both kinds, including the
server's own (`prepared-run.release`, `delegated_task.request`, …): T3's
`dispatchCommand` decodes the whole `OrchestrationV2Command` union, which
carries commands only T3's server should send.

**Refusals.** A refused frame is `t3.send`'s JSON-RPC error; nothing of it
reaches T3. The client fails the request it was sending with the error's
`message`.

| Code | `data.body.error` | When |
|---|---|---|
| -32003 | `tag_not_allowed` (`tag`) | The Request's tag is not in this kind's table, or T3 has no such tag |
| -32003 | `command_not_allowed` (`commandType`, `null` when missing) | A dispatch command type not in this kind's list |
| -32003 | `frame_not_allowed` (`frameTag`) | A `_tag` clients do not send |
| -32602 | `malformed_frame` | Not JSON, not an object, or a Request whose keys or types are wrong |
| -32001 | `approval_signature_required` | `runtime-request.respond` without `x-cupola-approval` |
| -32001 | `approval_signature_invalid` | The header is not the signature object, or the signature does not verify |
| -32012 | `approval_signature_stale` | `issuedAtMs` more than a minute from the host's clock |
| -32009 | `approval_nonce_used` | The `actionNonce` was used before |
| -32013 | `frame_too_large` (`maxBytes`) | The assembled frame passed 256 KiB |

Messages are plain sentences: "This isn't available from this device.",
"This isn't a message Cupola can pass on.", "Answer this request on a paired
device that can sign it.", "The answer's signature doesn't match.", "This
answer is out of date. Try again.", "This answer was already sent.", "This
message is too large to send."

### Approval signature

An approval or a question's answer is `orchestration.dispatchCommand` with
`type: "runtime-request.respond"`. It carries the device's action signature
in the Request header `x-cupola-approval`, whose value is a JSON object:

```json
["x-cupola-approval", "{\"actionNonce\":\"…\",\"issuedAtMs\":1762992000000,\"expectedState\":\"pending\",\"signature\":\"…\"}"]
```

The rules are `approvals.resolve`'s ([Approvals](#approvals)): the device's
paired P-256 key signs a `wonder-action-v1` transcript (`clients/t3/cupola/api/src/transcript.ts`
`ActionTranscript`; raw `r||s`, unpadded base64url), bound to its session's
CSRF token, with `issuedAtMs` within a minute of the host's clock and
`expectedState` `pending`. The lines:

```text
wonder-action-v1
runtime-request.respond
/t3/threads/<threadId>/runtime-requests/<requestId>
<lowercase hex SHA-256 of the payload in RFC 8785 (JCS) form>
<actionNonce>
<the session's CSRF token>
<deviceId>
<hostInstallationId>
<issuedAtMs>
pending
```

The ids are percent-encoded as one path segment each (everything except
`A-Z a-z 0-9 - . _ ~`). The body hash covers the whole command payload as sent
(`type`, `commandId`, `threadId`, `requestId`, `decision`, `feedback`,
`answers`, `attachmentsByQuestionId`), so a decision cannot change after
signing. One difference from `approvals.resolve`: T3's requests have no
host-issued nonce, so the device makes `actionNonce` (at least 16 random bytes,
base64url) and the host claims it once in the same replay store as every
signed action. The host checks presence, freshness, the signature and then the
nonce, and forwards the Request with `headers: []`, so T3 never sees the
header. Whether the request is still pending is T3's answer (a typed failure
in its `Exit`). Both device kinds sign; the owner is not served. Other
commands and tags need no signature; the header is dropped from them like any
other.

### HTTP through `http.request`

While the host advertises `t3Socket`, `http.request` also reaches a few of T3's
HTTP routes: the path `/api/v1/t3/<rest>` is T3's `/api/<rest>`, with the query
unchanged. The host adds this device's T3 session and
`x-t3-orchestration-protocol: 2` and sends nothing else from the client. Path
checks are those of every `http.request` path (ASCII, no `.` or `..` segment,
no `//`, `#` or `\`), and a thread id is one segment. Both kinds get the same
paths; every other `/api/v1/t3/` path is `-32004` "This isn't available
through the relay.", as on older hosts.

| Method and path | T3 route (`environmentHttp.ts`) | For |
|---|---|---|
| `GET /api/v1/t3/orchestration/shell` (`omitIdleSubagents`, `omitOlderSettled`) | `/api/orchestration/shell` (`:714`) | `subscribeShell` with `httpSnapshotFallback` answered `snapshot-required` |
| `GET /api/v1/t3/orchestration/threads/<threadId>` | `/api/orchestration/threads/:threadId` (`:722`) | A cold open from a server without snapshot pagination |
| `GET /api/v1/t3/orchestration/threads/<threadId>/bounded` | `…/bounded` (`:738`) | A bounded first page |
| `GET /api/v1/t3/orchestration/threads/<threadId>/history?cursor=…` | `…/history` (`:747`) | Older turns from `historyCursor` |
| `GET /api/v1/t3/assets/<token>/<file>` | the signed `relativeUrl` from `assets.createUrl` (`/api/assets/<token>/<file>`) | Previews and downloads (below) |
| `POST /api/v1/t3/attachments/upload/<attachmentId>` | the signed `relativeUrl` from `attachments.createUploadUrl` | Uploads, staged (below) |

Answers are `http.request` results as above (`status`, `contentType`, the base64
`body`; T3's typed errors are in the body), bounded by its 16 MB answer limit.
`responseCompression: "deflate-raw"` (when `historyCompression` lists it) works
on the four orchestration paths.

**Assets.** The device mints the URL with `assets.createUrl` on its T3 socket and
asks for the same path under `/api/v1/t3/assets/`, query unchanged. The signed
token is the credential: T3 checks its signature, expiry and file, and the host
sends T3 no session, cookie, range or other header for it. Only a sealed call
reaches this path; plain HTTP answers 404 even with a session. Answers:

- `200`: the whole file (no ranges), T3's `contentType`, and `sha256`, the hex
  SHA-256 of exactly the bytes in `body`. The host sends a 200 only when the
  body's leading bytes match its type (a PNG is a PNG, text is UTF-8 text,
  `application/octet-stream` is anything). Check `sha256` and the type you
  minted before showing or saving the file; key caches by `sha256`.
- `422`, `errorCode: "asset_type_mismatch"`: the body is not the type T3 served
  it as; none of it is sent.
- `404`, `errorCode: "asset_not_found"`: T3 refused the token (changed, expired,
  or the file is gone). Mint a new URL to retry.
- `503`, `errorCode: "t3_unavailable"`: T3 did not answer within 30 s
  (`502` with the same code for an encoded answer the host cannot check).
- `413`: larger than the 16 MB answer limit. T3's other statuses pass through
  without `sha256`.

`sha256` is a result field of this path only; no other route sets it.

**Uploads.** T3 takes an upload as one POST, larger than one sealed request, so
the host stages it. Each call on the upload path carries
`upload: {"offset","totalBytes","sha256","contentType"}` (`sha256` is the hex
SHA-256 of the whole file, 64 lowercase characters; `contentType` is a type and
subtype, with optional parameters) and at most 128 KiB of the file in `body`,
as base64. Chunks go in order: a chunk whose `offset` is not the staged length
answers status `409`, `errorCode: "upload_offset"` and `staged`, from which the
client resumes (also after reconnecting). A chunk that names another
`totalBytes`, `sha256` or `contentType` than the staged upload, or arrives
while the whole file is on its way to T3, answers the same `409`. The exception
is a chunk at `offset` 0: it restarts the upload with the values it names and
the earlier staged bytes are discarded, so a client replaces a file by sending
it again from the start. A chunk that does not finish the file answers status
`202` with `staged`.

When the last chunk arrives the host checks the hash (status `422`,
`errorCode: "upload_integrity"`) and then, for a `contentType` that promises a
format (a picture, sound, movie, or a type the host has a signature for, such
as PDF), that the bytes are that format (status `415`,
`errorCode: "upload_type_mismatch"`). Either refusal discards the staged bytes
and sends nothing to T3. Other types are files of any content, as T3 takes
them. The host then posts the whole file to T3 with `Content-Type` and returns
T3's answer; if T3 does not take it within 60 s the answer is status `503`,
`errorCode: "t3_unavailable"`.

`totalBytes` is at most 50 MiB (T3's file limit; T3 checks its 10 MiB image
limit itself). Status `413`, `errorCode: "upload_too_large"` answers a
`totalBytes` over that, a chunk over 128 KiB, and a chunk that would take the
staged bytes past `totalBytes` (that upload's staged bytes are discarded). A
device has at most 4 uploads staged at once: a fifth answers status `429`,
`errorCode: "upload_busy"`, unless one of the four has had no chunk for 30 s,
which then gives up its place. Staged bytes are deleted after the post, after
10 minutes without a chunk (T3's upload link lifetime) and when the device is
revoked. Every refusal's body is `{"error": <errorCode>}`, with `staged` beside
it for `upload_offset`.

These calls are `-32602` and stage nothing: the upload path without `upload`;
`upload` on any other method or path; an `upload` that is not exactly the four
fields; a `body` that is not canonical base64; a `sha256` that is not 64
lowercase hex characters; a `contentType` that is not a type and subtype.
`"upload": null` is the same as no `upload`. `staged` is a result field of
upload calls only.

### Limits

- Inbound: an assembled T3 frame is at most 256 KiB (262,144 bytes of UTF-8).
  Each `t3.send` request must also fit the 256 KiB request limit with its
  JSON-RPC envelope and escaping, so send a long frame in parts (`more: true`);
  128 KiB parts always fit. The part that takes a frame past the limit is
  refused with `frame_too_large`, the frame is discarded, and later parts of it
  are refused until one without `more`. One frame is assembled per socket at a
  time.
- Outbound: a T3 frame is at most 16 MiB (16,777,216 bytes), delivered as
  `t3.frame` parts of at most 384 KiB, so each fits a sealed event frame; a
  larger one ends that socket with `t3.closed` code 1009.
- 4 sockets per connection (`-32092` beyond); `t3.open` waits at most 10 s.
- Uploads: 128 KiB per chunk, 50 MiB per file, 4 staged per device.

### Ordering and backpressure

- Frames reach T3 in the order the host reads the `t3.send` requests on the
  connection, so a client may send without waiting for each answer (within the
  32 requests in flight).
- T3's frames arrive in T3's order. The parts of one frame are consecutive, with
  nothing of that socket between them; other sockets' notifications and
  events may interleave. `t3.closed` comes after the socket's last `t3.frame`.
- A `t3.frame` may arrive before the answer to the `t3.send` that caused it:
  register a request id before sending it.
- Streams use Effect's own flow control: T3 sends a `Chunk` and waits for the
  client's `Ack` with that `requestId` before sending more of that stream. The
  client acks each chunk after applying it; the host forwards acks and adds
  no flow control of its own.
- `t3.frame` notifications count against the connection's 128 MiB of unread
  answers and events. When it is full the host stops reading that T3 socket,
  so T3 waits; a `t3.frame` is never dropped or replaced by `BUSY`. A client
  that stops reading stalls only its own sockets.

### Close and errors

| Code | `data.body.error` | When |
|---|---|---|
| -32003 | — | Not a paired device on the sealed socket |
| -32092 | — | A fifth socket on one connection |
| -32103 | — | `t3.open` while the T3 server is not running or did not accept within 10 s; retry later |
| -32004 | `socket_not_open` | `t3.send` or `t3.close` with an `id` this connection never opened, or after `t3.close` |
| -32010 | `socket_closed` | `t3.send` after `t3.closed` for that `id` |

Everything else is in the refusal table above. The sockets of a connection end
with it (closed, revoked, expired or idle), without notifications; revoking a
device also revokes its T3 session. To recover, open a new socket, subscribe
again with `afterSequence`, and resend unanswered commands with the same
`commandId`: the plan has the phone's Outbox key become `commandId` so a resend
returns the first receipt (T3-BACKEND.md 2.2). Requests that were in flight on a
closed socket get no `Exit`; the client fails them itself.

### Compatibility

- Old hosts do not advertise `t3Socket` (the `t3.*` methods are `-32601` and
  the `/api/v1/t3/` paths `-32004`). The phone keeps its current route path and
  uses it for any host without `t3Socket`, so a tester who updates the app
  before a computer keeps chatting with it; that path is deleted after the
  release (T3-IOS-PRUNE).
- A host that advertises `t3Socket` keeps the chats in T3's store, so the
  phone does not fall back to the routes when `t3.open` fails: it shows the
  computer as starting and retries.
- Older app builds ignore the unknown capability, as clients ignore unknown
  result fields.
- The tables are tied to T3 at `24e77473`. When the fork moves, rerun
  `check.py`; a tag T3 renamed or removed fails it, and a new tag is refused
  until it is added here.

### Test vectors

Plain JSON in [`tests/fixtures/t3-socket/`](tests/fixtures/t3-socket/), for the
host's and the phone's tests:

| File | What |
|---|---|
| `allow-list.json` | The tables above, per device kind, and the browser's refused-by-design list |
| `requests.json` | One allowed frame per tag and per command type for each kind, and refused frames for each kind (tags, command types, malformed frames, frame kinds), with what the host forwards or answers |
| `approval.json` | A signed `runtime-request.respond` with its canonical body, hash and transcript, its forwarded (stripped) form, signed answers, and the unsigned, altered, stale and replayed refusals; the key is `tests/contracts/native/signing-v1.json`'s test key |
| `limits.json` | Inbound frames of exactly 256 KiB and one byte more, sent in parts; a 1 MiB T3 frame's parts; a T3 frame over 16 MiB |
| `stream.json` | `initialize`'s capability, `t3.open`, a stream with `Chunk`, `Ack` and `Exit`, a `snapshot-required` resume through `http.request`, `t3.close`, and a dropped socket |
| `interrupt.json` | A `subscribeThread` ended with `Interrupt` |
| `http.json` | Served and refused `/api/v1/t3/` paths and a staged upload with an offset error and an integrity failure |

`python3 -I tests/fixtures/t3-socket/generate.py` rewrites them
from the contracts (it needs Python's `cryptography`); `check.py` beside it checks them (JSON, every name in
the contracts, a vector for every table row, refusals for each kind, the
signatures) and prints the counts.
