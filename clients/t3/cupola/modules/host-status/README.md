# host-status

Owns the host's identity and readiness: health, readiness, status, proof, name, runtime capabilities,
provider runtimes. See [PORTING.md](../../../PORTING.md). Verify with `bash clients/t3/check.sh` and
`clients/t3/cupola/oracle-replay/oracle-replay --target ts --only host-status`.

| Route | RPC | Rust |
| --- | --- | --- |
| `GET /healthz`, `GET /readyz` | | `lib.rs` `healthz`, `readyz` |
| `GET /api/v1/host/status` | `host.status` | `lib.rs` `host_status` |
| `GET` / `PUT /api/v1/host/name` | `host.name`, `host.rename` | `host_name.rs` |
| `GET /api/v1/host/proof` | | `lib.rs` `host_proof` (`tests/oracle/lan/host-proof` replays) |
| `GET /api/v1/host/providers` | `host.providers` | `provider_runtime.rs` `status`; rows are T3's providers (below) |
| `GET /api/v1/runtime/capabilities` | | `lib.rs` `runtime_capabilities` |
| `GET /api/v1/account/usage` | | `account_usage.rs`; rows are T3's `usageLimits` (`src/usage.ts`, below) |
| `GET`/`PUT /api/v1/host/settings`, `GET /api/v1/host/checks`, `POST /api/v1/host/checks/fix`, `PUT /api/v1/host/relay` | | Cupola's own: Settings (below) |

## Settings: `cupola setup` and `status --check` from Cupola for Chrome

`src/settings.ts` serves Cupola for Chrome's Settings (docs/cupola-settings-map.md). It runs Cupola's
own CLI (`CUPOLA_CLI`, `[node, cli]`, which the supervisor sets), so the terminal and Settings share
one `setup` and one set of checks: the read is `cupola __host-settings` (cli/src/hostSettings.ts), a
change is `cupola __host-settings apply ID <setup flags>` started detached (in its own systemd scope
under a service, since a change can restart or uninstall the service that runs this host) and
answered `202`; its record (`<data>/headless/settings-change.json`) is read back once the host
answers again. The checks are `cupola status --check --json` with each fix that is an action as a
button (`settingsCheck`): the login service, and macOS's permissions (`cupola permissions grant`).

The relay's on/off is `PUT /api/v1/host/relay`, which runs `cupola relay on|off`: the relay's own
settings route keeps the Rust host's rule (the loopback capability only; the oracle records a paired
device refused there).

Only the owner at the computer may use them (`src/atComputer.ts`): the loopback capability, or a
paired device whose sealed channel arrived on the loopback listener (Cupola for Chrome there). A
host started without its CLI (a bare server in tests) answers 501 `NO_CLI` (Settings then offers no Try
again). Tests:
`test/status.test.ts` (Settings' routes with a stand-in CLI),
clients/chrome/tests/browser/host-settings.spec.ts (a host `cupola start` runs, end to end).

## Readiness and providers: what T3's server knows

In Rust, `/readyz`, host status (`execution`), `host.providers` and runtime capabilities read the
host's own Codex and Claude runtimes (`Ingestion::readiness_report`). In the fork the agents are
T3's. T3's `ProviderRegistry` keeps one `ServerProvider` snapshot per provider instance and writes
every change to `<baseDir>/caches/<instanceId>.json`. Cupola's host is not inside T3's server Layer,
so `src/providers.ts` reads those files (T3's `ServerConfig.providerStatusCacheDir`), decoded with
T3's own schema. Nothing upstream changes. The Codex binary the host was given
(`WONDER_CODEX_BIN`) is still checked once at start, as the Rust launch does: one whose `--version`
fails is a runtime Cupola refuses.

Mapping, per Rust provider family (T3 driver: `codex`, `claudeAgent`, `opencode`, `cursor`; T3's
other drivers have no Rust family and are not reported; of several instances, the driver's
default one, else the first by id):

| Rust runtime state | From |
| --- | --- |
| incompatible (`runtime_incompatible`) | Codex only: `WONDER_CODEX_BIN` fails `--version` |
| alive, ready (`ready`) | T3: installed, status `ready` or `warning` |
| alive, not set up (`not_set_up`) | T3: as alive, with `auth.status` `unauthenticated` |
| not alive (`runtime_unavailable`) | T3: installed, status `error`; or a Codex binary that passes with no T3 snapshot |
| not in the report | T3: not installed, disabled, or no snapshot yet |

`readiness.ts` then computes the report as `readiness_report` does from those states (overall ready
when any provider can take work; `recovering` when one runs but none can take work; all refused is
`runtime_incompatible`), with one addition for the fork: **T3's agents that no Rust family names**
(ACP agents through `acpRegistry`, Grok, Pi and the rest) count toward the overall answer. The phone's
contract has no provider row for them (ids are the four families), but a host whose only agent is one
of them takes work:

| T3 snapshot of an agent with no family | Overall `/readyz`, host status `execution` |
| --- | --- |
| enabled, installed, `ready` or `warning`, not signed out | ready (200) |
| as above but `auth.status` `unauthenticated` | `recovering` unless a provider is ready |
| `error`, disabled, not installed | does not count |

Instances of a family's own driver never count this way (a second Codex instance cannot make a refused
Codex ready); their family row decides. Runtime capabilities answers 503 as Rust's failed Codex start when
Codex is refused or not alive; otherwise it lists the enabled Skills of T3's Codex snapshot. T3 does
not report Codex's Apps or MCP servers, so both lists are empty with the Rust host's own warnings
("Available Apps could not be loaded.", "MCP connection status could not be loaded.").

## `host.providers`: every provider T3 has

`GET /api/v1/host/providers` is the owner's at the computer (`cupola status`, `cupola doctor`); no
phone reads it and the oracle leaves it out. The Rust host listed its own Codex and Claude runtimes
there, and a missing one read "Cupola's Claude runtime is missing. Reinstall Cupola". The fork has no
runtime of its own, so that sentence was never true of it (LIVE-CHECK-2 finding 4). The answer is now
`{ checked, providers }` (`Readiness.providersReport`):

- `checked` is false until T3 has written a snapshot (still starting); then `providers` is empty and
  nothing is said of any provider.
- One row per provider instance T3 has, the four families first, then T3's other agents (Grok, Pi,
  ACP agents and the rest), turned off ones included:

| Key | From T3's snapshot |
| --- | --- |
| `id`, `driver`, `name` | `instanceId`, `driver`, `displayName` (else the family's name, else the id) |
| `enabled`, `installed`, `version`, `status`, `checkedAt` | as T3 reports them (`enabled` is also false when `status` is `disabled`) |
| `signedIn` | `auth.status`: `authenticated`, `unauthenticated` or `unknown` |
| `running` | enabled, installed, `status` `ready` or `warning`, and not a Codex Cupola refuses |
| `ready` | `running` and not `unauthenticated`: it can take work |
| `incompatible` | Codex instances when `WONDER_CODEX_BIN` fails `--version` |
| `starting`, `updatePending` | always false: T3 starts a provider per session and runs its own updates |
| `detail` | why it is not ready, else null: T3's own `message` (with "T3 Code" read as "Cupola"), else a sentence for turned off, not installed, signed out or failed |

`cupola status` prints one line per provider turned on (`Agents:`), and `cupola doctor` reports the
ready ones and warns of each one that is not, from this answer; while the host is not running doctor
still looks for the programs on PATH. `clients/t3/cupola/server/test/status-after-send.e2e.ts` runs
a throwaway host, sends through T3's scripted test provider and checks all three.

Not in the fork: the chat projector's health that Rust folds into readiness (storage, recovery,
backlog) is T3's orchestration.

## Where the port differs from Rust

- The host's own name is read once at start (`State.systemHostName`), as Rust does; on macOS from
  `scutil`, elsewhere `WONDER_HOST_NAME`, then the hostname.
- `features` lists the voice features on every platform but Windows, where Rust has `cfg!(unix)`.
- `updated_at` of a saved name is Effect's ISO time (`2026-11-17T00:00:00.000Z`), the same form as
  chrono's `to_rfc3339_opts(Millis, true)`.
- Readiness, providers and capabilities come from T3 (above). `codexStartFailure` names ChatGPT's
  Codex by a `ChatGPT.app` path component only; Rust's Windows ChatGPT install check is not ported.

## Known Rust quirks

- A provider that runs but is not set up has the reason `not_set_up` in `/readyz` and host status
  (`ingestion.rs` `provider_readiness`), which `executionReadiness` in
  `packages/protocol/schemas/wonder-http-v1.json` does not list. Ported as is.

## Tests

`test/status.test.ts` (host status, the name, the proof) and `test/providers.test.ts` (readiness,
providers, capabilities). Rust tests and where they are:

| Rust test | Here |
| --- | --- |
| `lib.rs` `host_readiness_is_degraded_until_public_tunnel_is_available`, `host_status_publishes_the_running_routes_a_phone_decodes` | `status.test.ts` |
| `host_name.rs` `chosen_name_is_the_one_host_status_reports` | `status.test.ts` |
| `lan.rs` `the_pairing_link_pin_verifies_the_host_proof_on_its_route_only` (the proof route) | `status.test.ts` |
| `ingestion.rs` `unsupported_codex_is_reported_not_ready_in_user_language`, `one_refused_provider_keeps_readyz_ready_and_is_reported_on_its_own`, `readiness_reason_separates_missing_runtime_from_recovery` | `providers.test.ts` |
| `provider_runtime.rs` `providers_report_runtime_state_and_reconnect_locally` (the providers half) | `providers.test.ts` |
| `rpc/tests.rs` `device_contract`'s `host.providers` | `providers.test.ts` |

`one_refused_provider_keeps_readyz_ready_and_is_reported_on_its_own` refuses Claude in Rust; here
only Codex can be refused, so Codex is the refused one and Claude runs. The reconnect half of
`providers_report_runtime_state_and_reconnect_locally` restarts a Rust runtime
(`POST /api/v1/host/providers/{id}/reconnect`), which this module does not own.
`crates/wonder-store/src/host_name.rs`'s test is in `cupola/store/test/hostName.test.ts`.

## Oracle

Eight of the nine scenarios replay the same: `status-and-name`, `secondary-route`, `malformed-frames`,
`home-route`, `home-route-origins`, `loopback-origins` (with `lan`), `extension-over-relay` and
`session-renewal` (with `relay`). `ready-host` now gets through its set-up (a chat through T3, whose
agent is T3's replay agent, an ACP instance) and its overall answers match: `/readyz` 200 "Ready",
host status `ready`. It still differs in two places, and `module.json` stays `ported: false`:

- The Codex row (`providers[0]`) is `runtime_unavailable` where the recording has it ready. The Rust
  host's Codex was `WONDER_CODEX_BIN`, the oracle's synthetic replay runtime. In the fork Cupola runs
  no Codex of its own; T3 does, and T3 has no Codex on the box. Pointing T3's Codex instance at the
  replay runtime was tried (`server.updateSettings`, instance `codex`, `binaryPath`): T3's probe refuses
  it ("Codex app-server provider probe failed: Invalid payload for method 'initialize' during
  'decode-payload'"), so T3 would report Codex failing, not ready.
- Runtime capabilities answers 503 (Codex not alive), where the recording has empty lists.

Either needs a lead decision outside this module: a Codex stand-in T3's driver accepts, or a known
difference (or re-recording) for `ready-host` that names the Codex row and capabilities.

## Account usage: each provider's own limits

`GET /api/v1/account/usage` (owner) lists every enabled T3 provider with the limits its harness gave
T3 (`usageLimits` on its snapshot: Claude's usage probe, Codex's `account/rateLimits/read`, and any
other driver that reads its own): `{checkedAtMs, providers: [{instanceId, driver, agentFamily, name,
available, unavailableReason, message?, accountLabel, checkedAtMs, windows: [{id, kind, label,
usedPercent, remainingPercent, windowDurationMins?, resetsAt? (epoch ms), modelIds?}]}]}`. Only
installed, enabled providers are listed. One with no limits is `available: false` with `unsupported`
(its harness offers none), `probeFailed` or `signedOut`, never zero. `?agentFamily=codex|claude|opencode|cursor` answers that
family in the phone's original shape (docs/protocol/RPC.md "Account usage"): 200, 501 unsupported,
503 otherwise. Cupola makes no model call for it.
