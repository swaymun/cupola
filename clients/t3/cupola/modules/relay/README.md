# relay

Owns the relay route: one Cloudflare Tunnel per host via `cloudflared`, provisioned with a phone's
one-time grant. Ported from `crates/wonderd/src/relay.rs` and the three handlers of
`crates/wonderd/src/lib.rs` (`relay_status`, `relay_settings`, `relay_enable`); see
[PORTING.md](../../../PORTING.md) and [RELAY.md](../../../../../docs/protocol/RELAY.md). Verify with
`bash clients/t3/check.sh` against `tests/oracle/relay/`.

This is Cupola's own relay (its relay service and Cloudflare's `cloudflared`), not T3's hosted one,
which stays off. Only the sealed socket (`/api/v1/rpc/sealed`) is served on the relay address.

| File | Rust source | What |
| --- | --- | --- |
| `src/relay.ts` | `relay.rs` | The status and settings files, `relay_origin` and its cache, the address checks, the relay service's client (`Worker`), the supervisor (`run`, `runTunnel`), `Cloudflared`, `Environment`, the `Manager`. |
| `src/cloudflared.ts` | (T3 Code v0.1.9 `packages/shared/src/relayClient.ts`) | The pinned `cloudflared` release per OS and processor (URLs and SHA-256 from T3), its download, checksum check, version check, activation by rename and pruning; the owner's answer file. |
| `src/signedAction.ts` | `lib.rs` `SignedActionFields`, `action_body_sha256`, `verify_signed_action` | The check of a device-signed action. The host's one copy, not relay-only: `devices`, `push`, `presence`, `live-activity` and `t3-socket` import it (`@cupola/module-relay/signedAction`). |
| `src/enableRequest.ts` | `lib.rs` `RelayEnableRequest` | The body of `relay.enable`: the grant, the label and the signed fields beside them. |
| `src/index.ts` | `lib.rs` 8662-8746, `main.rs` | `layer`: the three routes, the host's manager, `resume` at start and `shutdown` at stop. `layerRelayRoute`: the host's `RelayRoute` seam (`relay.json` read as `relay_origin` reads it). `layerWith(environment)` for tests. |

`relay.status`, `relay.set` and `relay.enable` need no code here: `rpc-core` routes them to the three
HTTP routes. The refusal of every other path on the relay address is `rpc-core`'s middleware
(`Origins.relayRefuses`), which asks `RelayRoute`.

The environment is the Rust host's: `WONDER_RELAY_ENDPOINT` (else `WONDER_PUSH_ENDPOINT`, else the
official push service), `WONDER_CLOUDFLARED` (else `cloudflared` on `PATH`, `/opt/homebrew/bin`,
`/usr/local/bin`, `/usr/bin`). Files in the data folder, all 0600: `relay.json`, `relay-settings.json`,
`relay-token`, `relay-cloudflared.json`.

## The relay's own `cloudflared` (Cupola's, after T3 Code)

The Rust host made the owner install `cloudflared`. This host can fetch it, after asking once:

- **Lookup**, at every tunnel start: `WONDER_CLOUDFLARED` if set (never replaced, nothing offered),
  else Cupola's managed copy in `<data>/tools/cloudflared/<version>/<platform>-<arch>/`, else one
  the owner installed (`PATH`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`; `cloudflared.exe`
  on Windows). One the owner installed is used at any version and never triggers a download.
- **The question.** With none found, `relay.json` turns `unavailable` with `CLOUDFLARED_QUESTION` as
  its detail (so `relay.status` shows it) and nothing is downloaded. `GET /api/v1/relay/cloudflared`
  answers `{state, source, version, question, detail}`; `POST` with `{"install": true|false}`
  answers it. Owner authority: `cupola relay cloudflared [--yes|--no]` on the computer (loopback
  capability), a paired phone or the extension through `http.request`. The answer is kept in
  `relay-cloudflared.json` (0600): yes stands for later starts, no shows `NO_CLOUDFLARED_MESSAGE`
  and the question stays answerable.
- **Install.** The pinned release (`PINNED_VERSION`, T3's table) for `process.platform`-`process.arch`
  (macOS arm64/x64 `.tgz`, Linux arm64/x64, Windows x64; Windows ARM64 uses x64) is downloaded with
  redirects followed (10 minutes, at most 256 MB), refused unless its SHA-256 matches, unpacked
  (`tar`) when it is a `.tgz`, run as `cloudflared version` to confirm the release, and renamed into
  place. A waiting relay then starts; a failure becomes the relay's detail and the question can be
  answered again.
- **No-gap swap.** When the running copy is an older managed release (a Cupola update moved the pin),
  the pinned one is fetched in the background, started beside it on the same token, and the old one
  is stopped only after the new one printed `Registered tunnel connection`. A replacement that exits
  or does not register within 2 minutes is stopped and the old one keeps running. After the pinned
  copy registers, older managed releases except the newest of them are removed.
- **Not taken from T3:** its hosted relay, sign-in, telemetry and the `--output`/metrics handling of
  its connector; the lock folder (one host owns a data folder, so a semaphore in the process does);
  the minimum version for a `PATH` copy.
- Tests: `test/cloudflared.test.ts` (asked first, checksum refused, owner's copy kept, no answer,
  an earlier yes, `.tgz`, the no-gap swap and a failed swap) and the phone's answer over its sealed
  channel in `test/routes.test.ts`, all against a stand-in release server on loopback. Windows
  renames and paths are written for but not run here (Linux box).

## Differences from Rust

- **Log lines.** Rust appends `relay_*` events to its JSONL log; here they are Effect log lines with
  the same event names and fields. No client sees them.
- **Words of a system error.** `The relay could not start: <error>` carries Node's text for the
  failure (`spawn … ENOENT`), not Rust's (`No such file or directory (os error 2)`).
- **`relay.enable` answers before the supervisor writes.** The view in the answer is read before the
  new supervisor's first write, always; in Rust that is a race the answer nearly always wins (the
  recordings show `off` with the waiting text, as here).
- **`RelayEnableRequest`** flattens `SignedActionFields` in Rust. `src/enableRequest.ts` is an Effect
  Schema struct with those fields beside its own. `test/serde-flatten.cases.tsv` (27 bodies, printed by
  real serde_json) holds it to reading and refusing the same bodies with the same status; a refusal's
  words are the schema's (rpc-core README, "Typed reading is Effect Schema").
- **Off keeps the address; on restarts it** (W18-FIX-RELAY-RESUME). Rust's `relay off` released the
  address at the service, so `relay on` waited for a new grant from the phone. Now off stops the
  tunnel and keeps the label (`relay.json` `enabled: false`, `state: "off"`), on reconnects at the
  same address without a restart, the service removes the unused tunnel after 10 minutes, and turning
  Reach from anywhere off on the iPhone releases the address (`410` on the next connect).
- **A data folder from before `relay-settings.json`** (`relay.json` on with a valid label, no settings
  file) counts as allowed: the host writes the file once at start, so an update keeps the relay on.
  Rust read a missing file as off.
- **Every refused connect is logged** as `relay_connect_refused {status, error, grant}` (never the
  token or proof). `403 invalid_proof` with this computer's clock within a minute of the service's
  `Date` means the label belongs to another host key (a replaced data folder): the supervisor stops
  and `relay.json` says to turn Reach from anywhere off and on on the iPhone (`KEY_MISMATCH_MESSAGE`);
  with the clock off it says so and keeps trying. `403 grant_required` stops the same way; other 4xx
  name the status and error in the detail. Rust retried all of these each minute behind "Can't reach
  Cupola's relay service".
- **The relay service is called with Effect's `HttpClient`** over `fetch`: 30 seconds, redirects not
  followed, no trace headers, as `reqwest` was configured.

## Known Rust quirks (ported as is)

- `PUT /api/v1/relay/settings` reads its body before it looks at the caller: a phone sending a
  malformed body gets axum's 4xx, not the 403.

## Rust tests

Translated tests keep their Rust name.

### `crates/wonderd/src/relay.rs` `mod tests` (13)

| Rust test | Where it went |
| --- | --- |
| `supervises_cloudflared_restarts_after_exit_and_turns_off_on_gone` | `test/relay.test.ts` |
| `waits_out_a_full_relay_and_drops_a_refused_grant` | `test/relay.test.ts` |
| `an_origin_other_than_this_labels_own_address_is_not_adopted` | `test/relay.test.ts` |
| `the_owners_setting_gates_the_tunnel_and_off_releases_the_address` | `test/relay.test.ts` as `the_owners_setting_gates_the_tunnel_and_off_stops_it`: off keeps the label now (see Differences) |
| `a_restarted_daemon_reconnects_without_a_grant_only_when_allowed` | `test/relay.test.ts` (Rust sleeps 50 ms before it looks for a request; here the manager is asked whether anything runs) |
| `installing_cloudflared_then_relay_on_starts_the_tunnel` | `test/relay.test.ts` |
| `a_paired_phones_signed_grant_starts_the_tunnel` | `test/routes.test.ts` (through the host's real router and a paired phone's session, where Rust builds a one-route router with the request extensions set) |
| `disable_treats_an_already_gone_host_as_done` | `test/relay.test.ts` |
| `every_spelling_of_the_relay_address_is_refused_and_no_other` | `test/relay.test.ts` |
| `relay_address_serves_only_sealed_rpc` | `test/relay.test.ts` |
| `router_refuses_the_pairing_page_for_every_spelling_of_the_relay_address` | `test/routes.test.ts` |
| `router_refuses_the_pairing_page_before_the_tunnel_registers` | `test/routes.test.ts` |
| `worker_host_key_is_the_raw_point` | `test/relay.test.ts` |

### `crates/wonderd/src/rpc/tests.rs` (the relay's)

| Rust test | Where it went |
| --- | --- |
| `the_owner_allows_the_relay_before_a_grant_can_start_it` | `test/routes.test.ts` |
| `a_paired_device_proves_its_session_and_keeps_todays_limits` | its relay lines (`relay.set` 403, `relay.enable` 401, the settings file) in `test/routes.test.ts` and, now that the routes exist, in `../rpc-core/test/host.test.ts` |

`test/routes.test.ts` also checks `actionBodySha256` against the JSON text serde_json writes, and
`test/enableRequest.test.ts` the recorded serde_json cases; they are named in plain words, not as
Rust tests.
