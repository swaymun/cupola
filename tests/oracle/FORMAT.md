# Oracle format

`tests/oracle/` holds what the last Rust host answered on every non-chat route the phone and the
extension use, as language-neutral JSONL: fixed golden files for Cupola's TypeScript host. A host
feature is right when a replay of its scenarios against that host, normalized with the same code,
gives the same lines. Chat routes (conversations, Projects, providers, agent tools) are outside this oracle:
the fork's own server provides them.

| Path | What |
| --- | --- |
| `<group>/<scenario>.jsonl` | One scenario: canonical records, one JSON object per line, keys sorted. Fixed; only a lead unit edits one ("Changing a recording"). |
| `COVERAGE.md` | Every non-chat RPC method and route with its number of recorded calls. Generated. |
| `gaps.json` | Why a group, route or method is not recorded, why a scenario file has no driver scenario (`rustOnly`), and which Rust tests a driver scenario replaced (`replaced`). Hand-written; `COVERAGE.md` quotes it. |
| `tools/` | The normalizer, the scripted driver and the coverage script (TypeScript). |
| `known-differences/` | Accepted differences between a recording and the TypeScript host, one `.diff` per scenario (its README). |
| `lead-units.txt`, `test-count-baseline.json` | Who may change this folder, and the floor for test and scenario counts (`scripts/check-port-hygiene`). |
| `crypto/` | Owned by W0-ORACLE-CRYPTO (handshake and signing vectors); nothing here writes to it. |

The group ids are the canonical ones: `rpc-core sealed events http-bridge pairing devices lan relay
host-status push presence live-activity computer-sessions computer-signaling computer-screens
computer-dock mac-dialogs simulators secrets-store voice terminal rescue host-update diagnostics
settings`. `tools/groups.ts` says which group owns each route and method, and which are chat (the
retired `secrets-vault`, `usage`, `dev-preview` and `connected-apps` routes count as chat: T3's own
services replace them).

## Where records come from

The recordings were made from the last Rust host, which has been retired. They are fixed golden
files: they cannot be recorded again. A deliberate change in what Cupola's host answers is a known
difference (`known-differences/`) or a lead's edit of the recording.

That host was built with a recorder that appended raw records at three places:

- the RPC connection loop: every frame a client sent, after decryption on a sealed connection,
  and every frame the host was about to write, before sealing;
- the HTTP router and the recovery listener: every request that did not come from an RPC
  connection, with its answer;
- the computer helper's stdio: every line written to or read from a helper process.

Raw files held session tokens and signatures of the throwaway host that wrote them; only
normalized records are committed.

Scenario files have four sources:

| File name | Source |
| --- | --- |
| `<group>/<name>.jsonl` | The scripted driver, `tools/scenarios/*.ts`: one fresh throwaway host per scenario, calls made one at a time. A replay drives these again. |
| `rpc-core/contract-rpc-example.jsonl` | The contract's example client over the Rust host's `cupola rpc` (recorded before the Rust host was removed; the client went with it). Not replayed. |
| `<group>/cargo-<test>.jsonl` | One of the Rust host's own tests that served real requests, recorded while `cargo test` ran it. No client can repeat these, so they are not replayed; `gaps.json` gives each its reason, and names the driver scenario that replaced each of the others. |
| `<group>/browser-<spec>.shapes.jsonl` | The extension's `*-host.spec.ts` runs; see "Browser shapes". |

A driver scenario is filed under the group it is about. It also holds the records it needed to
get there (pairing, the sealed sign-in); every record carries its own `group`.

Two kinds of driver scenario were recorded from the client's side, as a replay observes every
scenario (`clients/t3/cupola/oracle-replay/src/observations.ts`), because the host's recorders
could not give the whole of them. A `supervised` scenario (the recovery route, group `rescue`)
talks to the supervisor, the daemon, and the daemon the supervisor starts when asked to restart,
and their recorders shared no clock to order the records by. A `clientRecorded` scenario
(`host-status/home-route-origins`) makes requests the home network listener refused before the
router, where the recorder sat.

### Platform scenarios

A scenario that only one operating system can drive names it (`platform` in `tools/scenario.ts`:
the system and why). The `simulators` and `mac-dialogs` groups are macOS only: they are recorded on
a Mac and replayed there. Elsewhere the replay reports them as not replayed with the
reason, and a ported group with only such scenarios as `other platform`, which neither passes nor
fails the gate.

The simulators scenarios run no simulator: the host's `/usr/bin/xcrun` hands every call to
`$DEVELOPER_DIR/usr/bin/xcrun`, and the scenario points `DEVELOPER_DIR` at a script
(`tools/scenarios/fake-xcrun.py`) that answers like `simctl` for a fixed set of simulators and
exits 64 for an argument vector it does not know. `/usr/bin/plutil` and `/usr/bin/codesign` are the
system's own.

## Record schema

Every record has `n` (its position in the file, from 1), `kind` and `group`.

| `kind` | Fields | Meaning |
| --- | --- | --- |
| `open` | `conn`, `transport` (`rpc` or `rpc-sealed`), `authority` (`owner` or `device`) | An RPC connection was accepted. For `rpc-sealed` this is after the handshake and the session frame. |
| `call` | `conn`, `transport`, `authority`, `id`, `method`, `params`; `route` for `http.request` | A request frame the client sent. `route` is the template of the route table the carried path matches. |
| `result` | `conn`, `id`, `method`, and `result` or `http` | The host's answer. For `http.request`, `http` is the decoded route answer: `method`, `path`, `status`, `contentType`, `errorCode`, `bodyEncoding`, `body`. |
| `error` | `conn`, `id`, `method`, `error` (`code`, `message`, `data`) | A JSON-RPC error. `method` is `null` when the frame could not be matched to a call. |
| `notify` | `conn`, `method`, `params` | A notification the host pushed: `event`, `events.batch`, `events.ended`, `terminal.*`. |
| `invalid` | `conn`, `frame` | A frame the client sent that is not a call (not JSON, a batch, no `id`). The host's answer follows as an `error` with `id: null`, or nothing. |
| `close` | `conn` | The connection ended. Placed after the last record of that connection. |
| `http` | `transport: "http"`, `caller` (`owner`, `device` or `none`), `method`, `path`, `route`, `requestHeaders`, `requestBody`, `status`, `responseHeaders`, `responseBody` | One HTTP exchange that reached the router from outside. |
| `helper` | `to` (`helper` or `host`), `message` | One line of a computer helper's stdio. |

Bodies (`requestBody`, `responseBody`, `http.body`, `helper.message`) are `null` when empty,
`{"json": …}` when the bytes parse as JSON, `{"text": "…"}` for other UTF-8, and
`{"bytes": n, "sha256": "…"}` for anything else or anything over 1 MiB. A body compressed for the
bridge (`bodyEncoding: "deflate-raw"`) is recorded inflated. `{"stream": true}` stands for a
WebSocket upgrade (status 101) or an event stream, whose bytes are not buffered.

`caller` is what the request carried: the loopback capability header (`owner`), a session cookie
(`device`) or neither (`none`). Credential headers (`cookie`, `authorization`,
`x-wonder-loopback-capability`, `x-wonder-csrf`) are recorded as `"<present>"`. Of the request
headers the recorder keeps `host`, `origin`, `content-type`, `upgrade`, `range`, `if-none-match`,
the host's own (`x-wonder-history-view`, `x-wonder-agent-families`, `x-wonder-revision`,
`x-wonder-preview-conversation`, `x-wonder-preview-cookie`) and every `mcp-*`; the normalizer keeps the response headers that are part of
the contract (`content-type`, `cache-control`, `set-cookie`, `location`, `retry-after`,
`x-wonder-error`, the security headers) and drops the rest (`date`, lengths).

`conn` names a connection by its order of appearance in the file (`c1`, `c2`, …).

## Normalization

`tools/normalize.ts` is the one normalizer; a replay must use it on its own observations. Each
scenario has its own placeholder table. A numbered placeholder is bound to one value: the same
value is the same placeholder everywhere in the file, and a different value is a different one,
so identity (this `deviceId` is the one that paired) is part of what is compared.

| Placeholder | Replaces | Rule |
| --- | --- | --- |
| `<uuid:N>` | UUIDs, anywhere in a string | pattern |
| `<secret:N>` | Credentials and random values: the string under a key ending in `token`, `secret`, `signature`, `nonce`, `csrf`, `challengeId`, `capability`, `hostKey`, `pin`, `clientKey`, `serverKey`, `humanCode`, `grant`, `verifier`, `sessionBinding`, `subscriptionId`, `cursor` or `etag`, the pairing `code` (six digits, with or without the space, bound as a whole value only; the Rust recordings' 12 hex characters), and the `secret=` of a pairing link | key name, or the link's own field; the value is then replaced wherever else it appears in the file (a pairing link carries its secret and key pin). A `humanCode` is one placeholder however it is cased |
| `<hex:N>` | Hex text of 16 characters or more (host epoch, digests) | pattern |
| `<token:N>` | Other base64 or base64url text of 20 characters or more that has the character mix of random bytes (device key coordinates, terminal ids, session cookies) | pattern; words joined by `-` or `_` are left alone |
| `<port:N>` | The port after `127.0.0.1`, `localhost` or `[::1]`, after a private address, and a number of 1024 or more under a key ending in `port` | pattern, key name |
| `<lan-ip:N>` | Private IPv4 addresses (10/8, 172.16/12, 192.168/16) | pattern |
| `<tmp:N>` | Paths under `/tmp`, `/var/folders` and their `/private` forms | pattern |
| `<pid:N>` | A number under `pid` or `processId` | key name |
| `<root>`, `<capability>`, `<box-hostname>`, `<computer-name>` | Seeded literals: the throwaway host's folder, its loopback capability, this box's hostname, and on macOS the ComputerName a host names itself by | exact text from the run's `literals.json`, longest first |
| `<time>` | RFC 3339 timestamps | pattern |
| `<time-ms>` | Integers, and 13-digit strings, that are milliseconds between 2020 and 2040 | value range |
| `<time-s>` | Integers in the seconds range under a key that names a time (`…At`, `…Seconds`, …) | key name and value range |
| `<offset>` | In a terminal record (a `terminal.*` method or a terminal route): a number under a key ending in `offset`, and a terminal's `sequence` (bytes written so far) | key name |
| `<output>` | The `data` of a `terminal.output` notification | see below |
| `<seconds>` | In a record of the recovery route: the number under `retryAfterSeconds` | key name |
| `<log-lines>` | In a record of the recovery route: a non-empty `logLines` | see below |

Kept exactly, whatever they look like: values under `sha256`, `bodySha256`, `method`, `kind`,
`type`, `error`, `errorCode`, `state`, `status`, `group`, `route`, `transport`, and the `data` a
client typed into `terminal.input`. Object keys go through the same text rules as values.

Deliberate limits, each because the alternative is not deterministic:

- **Times are not numbered.** Whether two timestamps are equal depends on the clock (two events
  in the same millisecond), so every time is the same unnumbered placeholder. A replay cannot
  check that `createdAt` equals `updatedAt`.
- **Terminal output is a marker, not bytes.** A shell's output arrives in chunks cut by the
  clock and names the box. Only the first `terminal.output` after each `terminal.attach` is kept,
  with `data: "<output>"`; later chunks are dropped. `terminal.grid`, `terminal.exit` and
  `terminal.closed` are kept as they are.
- **A pairing link's secret is one placeholder, claimed or not.** The offer's answer names only
  the secret's first ten characters (`humanCode`). Without a rule for the link, the secret of a
  link nobody claimed was that placeholder followed by a remainder judged on its looks, which is
  not the same for every random value; and a typed code (upper case) was a second placeholder
  only when the secret had a lower-case letter among its first ten.
- **The recovery route's log tail is a marker, not lines.** `logLines` is the end of the daemon's
  own log: which lines there are and what they measure differs from run to run. The scenario
  checks what must hold of them (that there are lines, and that none names the session, the
  phone or the home folder). How long a rate limit still runs (`retryAfterSeconds`) depends on
  when the first request was made.
- **Hex and random-looking text are placeholders even when stable.** A digest of fixed bytes
  becomes `<hex:N>` unless its key is in the kept list. The comparison still checks that the same
  digest appears in the same places.

### Order

Records are in the host's own order (the recorder numbers them under one lock), with three
exceptions for what the host does on its own clock:

1. **Notifications float past exchanges in flight.** An exchange is an RPC call until its
   answer, or an HTTP request from its start to its answer. A notification recorded while an
   exchange was in flight is placed after it. A run of such notifications is ordered by
   connection, keeping the host's order within a connection.
2. **A connection's `close` follows that connection's last record.** A connection the host had
   not finished closing when it stopped gets its `close` there too.
3. **Helper transcript.** Helper stdio runs beside the HTTP calls that cause it, so `helper`
   records come after everything else, as a transcript: each request the host wrote
   (`to: "helper"`, in the order written), followed by the helper's answer with the same `id`
   and whatever the helper pushed before its next answer. Lines of a worker that uses no ids
   (source discovery) follow the request written last before them.

### Barriers

The driver makes calls one at a time and, where the host reacts on its own clock, waits before
the next call. Requests made only to wait, or to set up a fixture, are dropped by the normalizer:

- an HTTP request with the header `x-wonder-oracle-barrier` (the host ignores it);
- an RPC call whose `id` is a string starting with `barrier-`.

`Context.settle()` in `tools/scenario.ts` is the event barrier: it reads the host's checkpoint
and returns once every subscribed connection has received every event up to it. A replay driver
needs the same barriers; it must not replace them with sleeps.

### Setup that needs a Project or a chat

Some groups are about something that belongs to a chat: a terminal opens in a conversation's folder
(`terminal/live-shell`). The chat
product is not part of this oracle, so the Project and the chat are setup, never compared: a
scenario asks for them with `host.project({ name, folders })` or `host.chat()` (`tools/host.ts`)
and gets back the ids its own calls then use. T3 serves chats on Cupola's host, so the replay
starts every host with `HostOptions.chats: "t3"`:

| `chats` | Host | How the Project and the chat are made |
| --- | --- | --- |
| `t3` | Cupola's TypeScript host (`oracle-replay --target ts` sets it) | T3's own protocol (`tools/t3.ts`): the owner signs in on T3's own socket as T3's desktop app does (the bootstrap secret in `$WONDER_DATA_DIR/t3/userdata/cupola-server.json`), `projects.mutate` with `project.create` on the first folder (a T3 project has one), and for a chat `server.updateSettings` adds T3's replay agent (`upstream/apps/server/scripts/dev-replay-agent.ts`, no model) and `orchestration.dispatchCommand` `thread.create` names it |

T3's socket carries no frame of Cupola's RPC, so none of this is observed. The Rust host made
them through its own routes; the ids are fresh UUIDs either way, so the group's own records name
them `<uuid:N>` alike. Nothing else of the setup is compared: a Project's name, its folders
and the chat's history are the chat product's.

### Waits a client cannot make

Two scenarios in `tools/scenarios/routes.ts` close a socket that held a sealed handshake's place
and then expect the place to be free. The host has no checkpoint for that; what orders it is the
host's own code, which gives the place back before it answers the close, and the driver waits for
that answer. A host that answers the close first can fail these two.

### Seeded literals

A driver writes `literals.json` beside the raw recording: exact text of that run and the name to
give it (`{"/tmp/…/host-AbC123": "root"}`). The host's name is fixed by `WONDER_HOST_NAME` and its
public origin by `WONDER_PUBLIC_ORIGIN` (`https://oracle-host.invalid`), so they appear as they
are.

## The throwaway host

`tools/host.ts` starts the host (its `wonderd` option; for a replay,
`clients/t3/cupola/oracle-replay/bin/ts-host`) in a new folder under `$TMPDIR/cupola-oracle/.local/` with its
own `HOME`, data, log, Codex and Claude folders, a random loopback capability and port, and
`PATH` reduced to system tools. Nothing of the caller's environment reaches it. Push, relay and
update services are names that cannot resolve (`*.oracle.invalid`), so nothing leaves the box, and
no model is called: the agent runtime is `/bin/false` (the host reports `degraded`), or, for
scenarios marked `replay`, the synthetic replay runtime (`scripts/replay-session-fixture.py`),
which gives `host.chat()` its workspace. Computer scenarios use
`tools/scenarios/fake-helper.py`, a scripted helper that captures nothing.

A device in the driver is `clients/chrome/link` (`tools/device.ts`): it pairs as the extension
does (claim with the extension's origin, the owner confirms with the code, session),
opens `/api/v1/rpc/sealed`, and signs actions with its P-256 key. `phone()` makes the same
device's HTTP calls outside the sealed channel, as a phone on the main route does (cookie, the
route's `Origin`, CSRF header).

A scenario asks for the host's other routes in its host options (`tools/host.ts`), and
`tools/scenarios/routes.ts` uses them:

| Option | What the host gets | How a scenario reaches it |
| --- | --- | --- |
| `home` | The home network listener (`WONDER_LAN_PORT`): TLS on this box's private address, self-signed by the host key. The box needs a private address on a real interface. | `host.home`: requests and sockets go to that address; `pinOf` checks the listener's key against the pairing link's pin. |
| `relay` | A relay service and a `cloudflared` that stand in for Cupola's, both on this box (`WONDER_RELAY_ENDPOINT`, `WONDER_CLOUDFLARED`): every connect gets a token and the address `https://r-<label>.oracle.invalid`, and the stand-in `cloudflared` reports a registered connection. | `relayOn()` turns the relay on as a phone does (setup, not recorded). The tunnel would end at loopback, so a request "over the relay" is sent to loopback with the relay address as `Host`. |
| `supervised` | The host under its supervisor (`cupola start --foreground`, `homeNetwork` on), which serves the recovery route on the port after the home network's and restarts the daemon. Its main route is Tailscale, which no throwaway host has, so it publishes no main origin and a device pairs over the home route. | `host.rescue`. |

## Replay

`clients/t3/cupola/oracle-replay` replays every driver scenario against Cupola's TypeScript host
and compares with these files (its README says how, and what gates a land). It drives a scenario
with `driveScenario` (`tools/scenario.ts`), the code the recording run used, and writes raw
records from the client's side: `tools/observe.ts` is the hook that hands it each RPC frame as
text. `cargo-*` and `contract-*` scenarios are not replayed: only the Rust host's own tests could
repeat them.

Only the units in `lead-units.txt` change anything under `tests/oracle/`
(`scripts/check-port-hygiene`); `known-differences/` holds the accepted differences of the port,
and `test-count-baseline.json` the floor for the number of tests and scenario files.

## Not recorded

- The sealed handshake itself (hello, welcome, the session frame): W0-ORACLE-CRYPTO owns it. A
  sealed connection that the host refuses before `open` (an unknown session) leaves only the 101
  of its upgrade.
- Frames of the two older WebSockets, `/api/v1/events` and `/api/v1/terminals/{id}/socket`: the
  upgrade is recorded, the frames are not. The same events and terminal stream are recorded
  through `events.subscribe` and `terminal.*` on the RPC connection.
- Requests an RPC connection makes into the router for a routed method: the `call` and its
  answer are the record; RPC.md's table names the route.
- What the host sends out (push service, relay service, OpenAI, `cloudflared`): nothing is
  reachable from a throwaway host, and the recorder has no hook there.
- Tests on a multi-thread runtime: their records carry no test name and are skipped.

## Browser shapes

The extension's browser tests poll and reconnect on their own clock, so their call order and the
state each poll catches differ from run to run. Their recordings are therefore shapes, not
transcripts: per group, one line per distinct `(transport, method or route, outcome)` with the
merged shape of its params and answer (keys and JSON types, no values). They show which calls the
shipped extension makes and what it reads from the answers; they are not replayed line by line and
`COVERAGE.md` does not count them.

## Changing a recording

The recordings cannot be made again: the host that wrote them is retired. When Cupola's host is
meant to answer differently, a lead unit (`lead-units.txt`) either writes a known difference
(`oracle-replay --target ts --write-known-difference GROUP/NAME --reason TEXT`) or edits the
scenario file by hand; `git diff tests/oracle` is the behavior change, so review it like code.

```sh
clients/t3/cupola/oracle-replay/oracle-replay --target ts --only devices   # replay one group
bun tests/oracle/tools/coverage.ts --check   # COVERAGE.md matches the scenario files
bun tests/oracle/tools/coverage.ts           # rewrite COVERAGE.md after a recording changed
```

A replay leaves its raw observations in `<work>/scenarios/<group>/<name>/observed/`; to normalize
such a folder by hand:

```sh
node tests/oracle/tools/normalize-cli.ts <observed dir> > scenario.jsonl   # node 24 or bun
```

The normalizer (`normalize.ts`, `groups.ts`, `routes.ts`, `files.ts`, `normalize-cli.ts`) runs
under node 24 and bun. The driver (`scenario.ts`, `device.ts`) needs bun: it sets the `Origin` of a
WebSocket, which only a non-browser client can.
