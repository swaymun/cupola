# t3-socket

T3 Code's own protocol inside Cupola's sealed channel: the phone's and the extension's chat
transport. The contract is [RPC.md, "T3 socket"](../../../../../docs/protocol/RPC.md#t3-socket) and
its vectors are `tests/fixtures/t3-socket/`; this module is the host side. It is not a
port of a Rust group (the Rust host never served the contract), so `module.json` says `ported: false`
and there is no oracle folder: the vectors are the tests.

A paired device calls `t3.open` on its sealed connection, sends T3's frames with `t3.send` and reads
T3's frames as `t3.frame` notifications. The host forwards only what the device's kind may send,
checks and removes the device's signature on an approval, and passes T3's answers on unread.

## On wherever the host runs

The module serves on every host (macOS, Linux, Windows; FIX-HOST-LIVE): phones and the extension
read their chats through it, and a host without it shows phones "Update Cupola". Starting the host
with `CUPOLA_T3_SOCKET=0` turns it off: `initialize` then lists the same methods and capabilities as
the Rust host, and `t3.*` is an unknown method (`-32601`), as the contract says of a host that does
not serve it. Only the oracle replay needs that (`oracle-replay/bin/ts-host` sets it), because it
compares against Rust recordings.

## Files

| File | What |
| --- | --- |
| `src/allowList.ts` | The request tags and `dispatchCommand` command types per device kind. The contract's table; `test/allowList.test.ts` fails when it differs from `allow-list.json` or names something T3 lacks. |
| `src/frames.ts` | `inspect`: one assembled frame becomes forward, forward without headers, or a refusal. The canonical (RFC 8785) hash and target a signed `runtime-request.respond` covers. |
| `src/approval.ts` | The signature check: `verify_signed_action` from `@cupola/module-relay/signedAction`, with this contract's refusals. |
| `src/sockets.ts` | `t3.open`, `t3.send`, `t3.close`, the `t3.frame` and `t3.closed` notifications, part assembly, the socket limit, `initialize`'s `t3Socket` capability. |
| `src/limits.ts` | The limits and the split of a T3 frame into parts between characters. |
| `src/refusals.ts` | Every error the three methods answer. |
| `src/upstream.ts` | `T3Upstream`: the seam to T3 (`dial`, `revoke`). Tests pass a scripted one. |
| `src/dialer.ts` | The live `T3Upstream`: T3's `/ws` on loopback, with a T3 session per device. |
| `src/index.ts` | `layer` (the switch), `layerOver(upstream)`. |
| `test/bench.ts` | Not a test: measures a throwaway host (start, sealed round trip, chat list and chat snapshots with hundreds of chats, memory, idle CPU) and writes JSON. `node test/bench.ts out.json`; `--release DIR` measures a built release (the unpacked output of `scripts/release-t3-linux.sh`) and not this checkout's source, `--only-start` stops after the starts, `--bare` leaves out the server's launch settings, `--together N` sets how many sockets ask for snapshots at once (`snapshotsTogetherMs`). |
| `test/profile.ts` | Not a test: says where that host's start time and idle memory go. A CPU profile of the start, V8's heap space by space, resident memory by mapping and a heap snapshot, each summarized into `summary.txt`. `node test/profile.ts out-dir [--release DIR] [--restart] [--bare]`. |
| `test/loadCost.ts` | Not a test: what each part of T3's server (contracts, each provider's protocol and SDK, source control, the rest) costs to load, in time and in heap that stays. `node test/loadCost.ts`. |
| `test/seedHost.ts` | Not a test: fills a running throwaway host with chats and one long chat (T3's replay agent, no model), for measuring a phone against it. |
| `test/dispatchBench.ts` | Not a test: how long a send takes to be accepted (`message.dispatch`), from a paired phone through the sealed channel or on T3's own socket of any T3 checkout (`--plain-t3`), idle or with other processes busy (`--load`) or writing to the drive (`--io-load`). Per send: the device's time, T3's own span and the host's frame path each way; what ran during the slowest sends; `table` and `trace` read the results and any T3 trace back. See "Measuring a send" below. |
| `test/commitStall.ts` | Not a test, and no T3 or Cupola code: one SQLite database opened as T3 opens its own, a small commit every 20 ms, and how late the event loop runs meanwhile. Shows that a commit on Node's main thread holds the whole server while other processes write to the drive, and that the same commit on a worker thread does not. |

## How frames reach T3: a loopback socket, not the in-process handler

T3's server is one exported Layer (`runServer`). The services its RPC handlers need (`layerWsRpc`'s
requirements) are composed privately inside it, so T3's `RpcServer` cannot be given our own protocol
handler without editing upstream or rebuilding its composition here, which every upstream pull would
break. T3's WebSocket route is the seam T3 keeps stable for its own clients, so the host dials
`ws://127.0.0.1:<T3's port>/ws?orchestrationProtocol=2` in the same process. T3 authenticates the
session and applies its own scopes on every request, as the contract asks.

**The device's T3 session.** `dialer.ts` builds T3's own `SessionStore` Layer on T3's database and
signing key (the Layer objects T3's server uses, as `@cupola/store/t3` does for the connection) and
issues one bearer session per paired device: subject `cupola-device:<deviceId>`, T3's standard client
scopes, the device's label. It never uses the desktop bootstrap token: exchanging that replaces the
computer app's own session (`replaceActiveForSubjectAndMethod`). Each `t3.open` gets a one-time
WebSocket ticket for that session. The device never holds a T3 credential. A session left by an
earlier run of the host is revoked when the device first opens a socket, and revoking the device
revokes its session.

## What `rpc-core` gained for this

Three additive pieces in `rpc-core/src/server.ts`, none of which changes an answer of a host
without this module:

- `RpcMethods.advertise`: a group outside the method table lists its methods, notifications and
  per-connection capabilities in `initialize`, and its registered handlers are then served.
- `Connection.notifyWaiting`: a notification that waits while the connection's unread answers are
  at their 128 MiB limit, instead of `notify`'s `BUSY`. A `t3.frame` is never dropped.
- `Connection.device`: the device and its session's CSRF token, for a signed action's check.

Handlers run one at a time in the order the connection's requests were read, so frames reach T3 in
that order. `t3.open` therefore holds the connection's reading for as long as T3 takes to accept
(at most 10 s when T3 hangs; a refused connection answers at once).

## Reading frames as T3 does

Frames are parsed with `JSON.parse`, the parser T3's own server uses, so the host and T3 always
agree on a frame's tag, command type and payload (a duplicate key means to both what it means to
`JSON.parse`). A Request with headers is rewritten from that parsed value, and the signed payload is
hashed from it, so what was signed is what T3 receives.

## Notes on the vectors

- `stream.json` names its device a phone, but its first Request is
  `orchestration.searchThreadStream`, which only the browser's table has. The stream is the same for
  either kind, so `test/stream.test.ts` replays it as the browser and pins the phone's refusal of
  that frame. The vector should use a phone tag.
- `thread.worktree.move` is in the browser's command list but not in T3 v0.1.10: it is Cupola's own
  addition in `clients/chrome/upstream`, which the vector generator reads. The host forwards it and
  T3 answers with its own decoding failure until the fork has the command. `test/allowList.test.ts`
  names the exception and fails once T3 has it.

## Measuring a send

`test/dispatchBench.ts` answers "how long until the computer accepts a message, and what was it
waiting for". It never touches a host it did not start: everything lives in the folder it is given.

```sh
cd clients/t3/cupola/modules/t3-socket
node test/dispatchBench.ts seed /tmp/bench/work --chats 320 --turns 200   # once; then: cp -R /tmp/bench/work /tmp/bench/template
node test/dispatchBench.ts run /tmp/bench/work out/idle-1.json --template /tmp/bench/template --sends 10 --probe --label idle
node test/dispatchBench.ts run /tmp/bench/work out/disk-1.json --template /tmp/bench/template --sends 10 --probe --io-load 6 --io-kind none --label disk
node test/dispatchBench.ts run /tmp/bench/work out/t3-1.json --template /tmp/bench/template --sends 10 --probe --io-load 6 --io-kind none --plain-t3 ../../../upstream --label plain-t3
node test/dispatchBench.ts table out                                      # Markdown tables, a row per --label
node test/dispatchBench.ts trace ~/some-host/t3/userdata/logs --over 500  # any T3 trace: the slow sends and what ran meanwhile
```

What PERF-DISPATCH measured with it (Mac mini, 2026-11-19, 50 sends per row; its report has the
tables). A send to a 200-turn chat is accepted in about 17 ms (worst 38 ms). Twenty busy processes
make that about 76 ms (worst 137 ms). Six processes writing to the drive make 32 of 50 sends take
over 100 ms and 8 of 50 over a second (worst 6.4 s), and a second device's read-only call waits as
long. In those the server's one thread is inside SQLite's `COMMIT`, in the `pwrite` to the WAL file
(`--sample 12` records the stacks), so every client waits, not only the sender. That is T3's own
design at v0.1.9: plain T3 v0.1.9 measures the same, and `test/commitStall.ts` shows it with no T3
code at all. T3 v0.1.10 moves the writer to a worker thread (`writerWorker` in
`packages/shared/src/nodeSqliteClient.ts`): 1 of 50 sends over a second there, and other clients
keep being answered. A send still waits for its own commit, however long the drive holds it. One
process rewriting a 32 MB file is enough to hold a commit for seconds (`test/commitStall.ts`). The
host's own frame path (sealed channel, `t3.send`, the loopback socket) is 0.3 ms in and under 2 ms
out when idle.

## Not served here

- `http.request` on `/api/v1/t3/orchestration/…` (the snapshot fallback, history pages) and
  `http.json`'s `served` and `refused` vectors: they need compression of T3's answers and `-32004`
  for the other `/api/v1/t3/` paths. Assets and staged uploads are served by the `http-bridge`
  module (`src/assets.ts`, `src/uploads.ts`; its tests replay `http.json`'s `upload`).
- `t3.closed` code `1012` (the host restarting T3 on purpose): T3 runs in this process, so there is
  no separate restart yet.

## Tests

`pnpm --filter ./cupola/modules/t3-socket run test` from `clients/t3` (part of `check.sh`'s `cupola`
step).

| File | What |
| --- | --- |
| `requests.test.ts` | `requests.json`, all 365 vectors. |
| `approval.test.ts` | `approval.json`, all 9, through the handlers with the vectors' clock, key and installation id; the canonical body, hash, target and transcript of each. |
| `limits.test.ts` | `limits.json`: inbound parts, outbound parts, a real 16 MiB + 1 frame on a real socket. |
| `stream.test.ts` | `stream.json` and `interrupt.json`, step by step. |
| `allowList.test.ts` | The tables against `allow-list.json` and T3's contracts; the phone is refused what the browser is refused by design. |
| `sockets.test.ts` | Who is served, the socket limit, the close and error table, ordering, backpressure. |
| `host.test.ts` | A served host and a real sealed socket over a scripted T3: `initialize`, a stream, the phone's mode chips and provider sign-in forwarded and cloud, peer and guest links and updates refused, a signed approval with the device's real session, 150 MiB to a device that stops reading. |
| `live.test.ts` | Cupola's own entry as a process with T3 inside. A paired phone adds T3's replay agent (`upstream/apps/server/scripts/dev-replay-agent.ts`, no model), subscribes to the shell, creates a thread, sends a message and reads the run's items, all through `t3.socket`. With `CUPOLA_T3_TRANSCRIPT_DIR` set it writes `t3-socket-live.frames.log`. |
