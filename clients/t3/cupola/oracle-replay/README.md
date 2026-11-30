# oracle-replay: the differential harness

Every host change lands through this. It replays the recorded scenarios
(`tests/oracle/**.jsonl`, [FORMAT.md](../../../../tests/oracle/FORMAT.md)) against Cupola's host,
normalizes what it observed with `tests/oracle/tools/normalize.ts`, and compares line by line.

    clients/t3/cupola/oracle-replay/oracle-replay --target ts --gate       # our entry; what check.sh runs
    clients/t3/cupola/oracle-replay/oracle-replay --target ts --only pairing --all-diffs
    clients/t3/cupola/oracle-replay/oracle-replay --help

It needs bun (the oracle driver does). `--target ts`, Cupola's TypeScript host, is the only target.

The recordings were made from the last Rust host and are fixed golden files: that host is retired,
so they cannot be recorded again. A deliberate change in what the host answers is a known
difference (below) or a lead's edit of the recording.

## How a scenario is replayed

A scenario is driven by the code that recorded it: `driveScenario` in `tests/oracle/tools/scenario.ts`
runs the same script against a fresh throwaway host, with the same pairing and sealed sessions
(`clients/chrome/link`), signatures and barriers. The recordings came from a recorder inside the
Rust host. A replay has no recorder inside the host, so it writes the same raw records from
the client's side (`src/observations.ts`) and hands them to the same normalizer:

| What | Where it is observed |
| --- | --- |
| HTTP requests and answers | `fetch`, wrapped (`src/taps.ts`) |
| WebSocket upgrades, with the answer's status and headers | our own small WebSocket client (`src/socket.ts`); the standard one hides them |
| RPC frames, plain and sealed, as text | the driver's hook, `tests/oracle/tools/observe.ts` |
| A computer helper's stdio | a tee in the helper's place (`bin/helper-tee.py`) |

Three things a client cannot see are settled by rule, each stated where it is applied:

- **What the host had sent before it read the next call.** Before every call the replay makes one
  round trip on each open connection (`host.name` with a barrier id), so frames in flight arrive
  first. These calls are not part of the observations.
- **A sealed session the host refused.** The host sends one error with no id and closes; for the
  host that connection never opened, and the replay forgets it.
- **Helper lines the host never read.** The helper's answers to the host's stop sequence (ids 98
  and 99) and a one-shot `--dock` run are in no recording, and are left out.

Scenarios recorded from the Rust host's own tests (`cargo-*`) or the RPC example client
(`contract-*`) cannot be repeated by a client: the test set its host up from
inside. They are listed as `not replayed`; `tests/oracle/COVERAGE.md` ("Not replayed by a client")
gives the reason for each one left, and names the driver scenario that replaced each of the others.
Browser shape files
(`*.shapes.jsonl`) are merged shapes, not transcripts, and are never replayed.

## The gate

A group is ported when its module says so in its own file, `clients/t3/cupola/modules/<group>/module.json`:

    { "group": "pairing", "ported": true }

The folder is named after the canonical group id. A module.json that leaves `ported` out is not
ported yet; one that leaves `group` out takes its folder's name. There is no central list: the registry is built
from these files on every run (and left in `<work>/ported-groups.json`).

`--target ts --gate` exits 1 when:

- a scenario filed under a ported group does not replay the same (every record of it, whatever
  group each record belongs to), or stopped early;
- a ported group has no scenario a client can replay;
- a known difference is stale, malformed, or names no scenario;
- a `module.json` is wrong.

Unported groups are replayed and reported with their rate, and do not fail. A scenario only another
operating system can drive (its `platform`, FORMAT.md "Platform scenarios": the macOS-only
`simulators` and `mac-dialogs` on Linux) is not replayed, with its reason; a ported group whose
scenarios are all such is reported as `other platform` and does not fail the gate.

Until the TypeScript host answers `GET /healthz`, no scenario can start; the replay asks once and
reports every scenario at 0% instead of waiting for each.

### What the TypeScript host must honor

`bin/ts-host` starts `cupola/server/src/main.ts` as the driver's host (its `wonderd` option), with the
environment of `tests/oracle/tools/host.ts`: `WONDER_LISTEN_ADDR` (`127.0.0.1:<port>`),
`WONDER_DATA_DIR`, `WONDER_LOOPBACK_CAPABILITY`, `WONDER_HOST_NAME`, `WONDER_PUBLIC_ORIGIN`, the
outside-service endpoints, `HOME`, and per scenario `WONDER_CODEX_BIN`, `WONDER_COMPUTER_USE_BIN`
and others. It must answer `GET /healthz` when ready and stop on SIGTERM.

Scenarios of the host's other routes (`tests/oracle/tools/scenarios/routes.ts`; FORMAT.md, "The
throwaway host") ask for more:

- `WONDER_LAN_PORT`: serve the home network route on this port of the box's private address, TLS
  with a certificate self-signed by the host key, and name it in host status (`routes`, kind
  `home`); the driver waits for that.
- `WONDER_RELAY_ENDPOINT` and `WONDER_CLOUDFLARED`: the relay service to connect to
  (`POST <endpoint>/v1/relay/hosts/{label}/connect`) and the `cloudflared` to run. Both are
  stand-ins on the box; the relay is ready once that `cloudflared` prints its registered line.
  From then on a request whose `Host` is the relay address came over the relay.
- `WONDER_EXTENSION_IDS`: extension IDs the owner added.
- A supervisor for the `rescue` group. The driver starts the `cupola` beside the launcher
  (`bin/cupola`; `HostOptions.supervisor` in `tests/oracle/tools/host.ts`) with
  `start --foreground` (config in `$WONDER_DATA_DIR/headless/config.json`, `homeNetwork` on); the
  recovery route is on the port after the home network's.

## Known differences

`tests/oracle/known-differences/<group>/<scenario>.diff`: `Reason: …` on the first line, then the
diff this tool prints for that scenario, exactly. See the README there. Only the lead's oracle
units may change that folder (`scripts/check-port-hygiene`).

## Proving it catches a bug

    ORACLE_REPLAY_MUTATE=devices clients/t3/cupola/oracle-replay/oracle-replay --target ts --only devices

changes one field of the first `devices` answer in each scenario before comparison; the run must
fail and show the field. If no answer of that group was replayed, it exits 2.

## Output

`<work>/` (default `clients/t3/.check/oracle-replay/ts/`, gitignored): `report.json`,
`ported-groups.json`, and per scenario `scenarios/<group>/<name>/` with `observed/rec-client.jsonl`
(raw observations), `observed.jsonl` (normalized) and `diff.txt`.
