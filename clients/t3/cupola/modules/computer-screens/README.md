# computer-screens

What can be shown: the window and simulator sources the phone's picker lists, the browser
permission prompt, and the remote screens agents share with `wonder_stream_screen`. Ported from
`crates/wonderd/src/computer_sessions.rs` (`simulator_sources` … `discover_sources`, the
`remote_*` routes) and `crates/wonderd/src/thread_tools/stream.rs` (`Streams`).

| File | What |
| --- | --- |
| `src/discovery.ts` | the source validators, `SourceDiscovery` (one persistent `--discover-sources` worker, a cache per query, backoff, idle retirement), `discoverSources` |
| `src/streams.ts` | the remote-screen registry: open, allow, decline, stop, frame, publish |
| `src/screens.ts` | the route handlers and their query extractors |
| `src/state.ts` | `ScreensState`: what this group keeps per host, stopped with the host |
| `src/index.ts` | the route table |

It serves over `computer-sessions`'s state (`layerStateLive`): the helper, its environment
(`Helper.helperCommandConfig`, `helperEnv`) and the daemon log.

## Verify

    bash clients/t3/check.sh
    clients/t3/cupola/oracle-replay/oracle-replay --target ts --only computer-screens

`sources-and-streams` replays at 100%. `computer-use-off` also calls
`GET /api/v1/runtime/capabilities` (group `host-status`, which defers runtime capabilities to the
T3 runtime mapping) and differs on that record only.

## Seams (other groups, not ported yet)

- `Screens.observeMacDialogs` and `Screens.macDialogsUnavailable`: `mac_dialogs::observe` (group
  `mac-dialogs`) and why the dialogs cannot be checked. `?macDialogs=true` answers 503 with that reason
  when there is one, 200 with the snapshot once one is known, and 503 "Checking the computer's dialogs."
  while a check runs (bounded by the watcher's 10 s first-snapshot timeout) or on a host that watches no
  dialogs (Linux, as tests/oracle/computer-screens records).
- The agent's `wonder_stream_screen` tool (the agent tools' port) fills `Streams` with `open`,
  `publish` and `finish`, and sets an entry's `stop` and `task` when it connects.

## Known Rust quirks (ported as they are)

- `POST …/browser-permission` answers 503 "Computer use is not set up" on any host but a Mac,
  and 202 `{"state":"asked"}` for a second tap while the prompt is up.
- `GET …/sources/windows` and `…/simulators` answer `{"available":false,"sources":[]}` when
  computer viewing is off, before any helper is asked.

## Differences that cannot be seen on the wire

- The JPEG and `sha256` of a frame are whatever the publisher hands in; the registry does not
  encode pictures (the Rust `encode_rgb` is the tool's).
- The discovery worker's launch counter is per process, not a Rust `static`; it only tells
  launches apart.

## Rust tests

17 Rust tests are translated one to one: the 16 source-discovery tests of `computer_sessions.rs`
(`test/discovery.test.ts`; the ones Rust runs only on macOS run here on every platform) and
`the_phones_routes_need_a_paired_device_and_serve_conditional_frames` of
`thread_tools/stream.rs` (`test/streams.test.ts`). That test's contract check skips the two
annotation keywords (`contentEncoding`, `contentMediaType`) the shared validator refuses and checks
the base64 itself. The other `stream.rs` tests test the agent's tool and its SSH transports, which
are not this group's. `test/routes.test.ts` checks that every route in module.json is served and
the query refusals.
