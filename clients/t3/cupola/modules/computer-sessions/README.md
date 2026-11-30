# computer-sessions

A paired device's live view of the computer: open (one view per host), read, quality, source,
admission, control (acquire, heartbeat, input, release, resume), end and agent takeover requests.
Ported from `crates/wonderd/src/computer_sessions.rs` (module.json has the ranges as measured when
the module was created; the file has grown since, and the functions are named by their Rust names
in the sources).

Cupola does not choose, inject or override any agent's computer-use tools (owner, 2026-11-17): an
agent has whatever computer use its own harness or the user's own MCP configuration gives it.
History: the Rust host's `computer_runtime.rs` (the Cua Driver choice, the overrides of Codex's
computer-use MCP servers, the "not set up" turn notice and the owner's
`GET`/`PUT /api/v1/settings/computer-use` switch) was ported here and then removed; it is not
part of this module. `WONDER_COMPUTER_USE_ENABLED` and `WONDER_COMPUTER_USE_BIN` are the computer
view's flag and capture helper only.

The capture and input stay in the existing helpers (the Swift helper on macOS,
`crates/wonderd/computer-helper` on Linux and Windows). The host starts one per view and pipes JSON
over stdio exactly as the Rust host does (`WONDER_COMPUTER_USE_BIN`, `WONDER_COMPUTER_USE_ENABLED=1`).

| File | What |
| --- | --- |
| `src/state.ts` | `AppState`: what the handlers read (identity, config, store, supervisor), and the seams below |
| `src/wire.ts` | request decoders, response shapes, validators, helper capability checks, wording tables |
| `src/signalingState.ts` | `SignalingState`, `ViewPhase`, the signaling snapshot |
| `src/helper.ts` | the helper's environment, launch, line framing, the token file |
| `src/linuxDesktop.ts` | `linux_desktop.rs`: the owner's current graphical login, resolved at each helper launch on Linux |
| `src/supervisor.ts` | `ComputerSessionSupervisor`, `superviseHelper`, `applyHelperValueWithSignaling`, takeover requests |
| `src/sessions.ts` | the route handlers (`create` … `end`, takeovers), `renewControl` |
| `src/channel.ts` | the supervisor's two channels, as thin names over Effect `Queue` and `Deferred` |

Every handler takes `(state, device, id, body)` as the Rust one takes its extractors, so a test calls
it directly; `index.ts` is the route table. `computer-signaling` serves its four routes over the same
state (`layerStateLive`), and `computer-dock` will open apps with `Sessions.renewControl` and
`Wire.OpenAppRequest`.

## Verify

    bash clients/t3/check.sh
    clients/t3/cupola/oracle-replay/oracle-replay --target ts --only computer-sessions

The oracle (`tests/oracle/computer-sessions/view-and-control.jsonl`) replays with no accepted
differences. `test/` holds the Rust tests, each under its Rust name (`fixture()` in `support.ts`
is `crate::ingestion::tests::fixture`; helper processes are real `/bin/sh` scripts, as in Rust).

## Seams (other groups, not ported yet)

- `state.conversationAllowed`: the host view only. A chat of an included Project (the Rust
  `computer_conversation_allowed`) is T3's to answer.
- `state.events`: every `computer_session_changed` event is journaled (`SyncStore.commitEvent`, as
  Rust) and published here; sending it to subscribers is group `events`.
- `state.logger`: the daemon log (group `diagnostics`). Records are kept in memory.
- An older phone's `mac-dialog` source intent opens the default (main) screen: Cupola no longer raises a
  dialog's window (owner 2026-11-17).
- `supervisor.shutdown` stops the view; source discovery and remote screens are `computer-screens`.

## Not ported

- **Windows helper ownership** (`launch_owned_helper` under `cfg(windows)`: the suspended start, the
  kill-on-close job object, the separate `--input-owner` process). Node has no job-object API; the
  helper is started as a plain child and killed with the view. A Windows unit owns this before release.
- **`helper_channel::peer_identity` / `require_peer_executable`**: `SO_PEERCRED` needs native code.
  The token file half is ported (`Helper.HelperChannel`).

## Known Rust quirks (ported as they are)

- `POST …/admission` always answers 503 with `granted: false`; `POST …/control/resume` always 409 `unsupported`.
- `DELETE` of a session that does not exist or is another device's answers 204; so does releasing a lease that does not match.
- `DELETE` maps any store failure to 409 "computer session generation mismatch".
- A device's `GET` of an ended view still answers 200 with `state: "ended"`.
- The takeover list is written from a `json!` value, so each request's keys are sorted, unlike the session and lease structs.

## Differences that cannot be seen on the wire

- Rust's `select!` picks a ready branch at random; the supervisor takes them in turn.
- The revocation broadcast cannot lag here, so a view never ends with `revocation_channel_unavailable`.
- A request's `u64` (generation, sequence, cursor) is a `bigint`; one above 2^53 − 1 matches no stored row.
- The request types are Effect Schema (`src/wire.ts`): a refusal names the path and what was expected
  (`actions[0].x: Expected number`), not serde's words. An `InputAction` is a union on its `type`.

## Rust tests

74 Rust tests are translated one to one (71 of `computer_sessions.rs`, 3 of `linux_desktop.rs`); the 11 of
`computer_runtime.rs` left with the agent computer-use code they tested. Not translated: the source-discovery tests of
`mod tests` (group `computer-screens`), `dock_route_lists_the_hosts_dock_and_serves_its_icons` and
`installed_apps_open_only_with_the_current_control_lease` (group `computer-dock`),
`windows_helper_that_cannot_join_its_job_is_refused_and_ended` (the job object above), and the two
peer-credential tests of `helper_channel`. The store's own tests are `cupola/store/test/computerSessions.test.ts`.
