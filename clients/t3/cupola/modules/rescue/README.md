# rescue

The recovery endpoint a host supervisor serves while its daemon is down: signed, fresh, one of
three commands. **`ported: true`**: the code and its Rust tests are ported, and the oracle's
supervised scenarios replay through Cupola's own supervisor, `cupola start --foreground`
(`cupola/cli`).

| What | Where | Rust |
| --- | --- | --- |
| Request/response types, the signed transcript | `src/protocol.ts` | `crates/wonder-api/src/rescue.rs` |
| Who may ask and what: signature, freshness, nonces, rate limits, the redacted log tail; `Rescue.handle` is the endpoint's whole router | `src/rescue.ts` | `crates/wonderd/src/rescue.rs` |
| The supervisor's half: `Shared` (the `RescueHost`), `port`, the `Watchdog` and its `probe`, `startEndpoint` (plain HTTP) | `src/supervisor.ts` | `crates/wonderd/src/headless/rescue.rs` |
| `Redactor`, `mentionsDevice`; the logger's `redactLogLine` | `src/redaction.ts` | `crates/wonderd/src/triage_redaction.rs`, `logging.rs` |

`layer` is empty: the endpoint is the supervisor's own listener, not a route of the daemon.

## Where it reads

- The device store is Cupola's `cupola_devices` in T3's database file (`RescueOptions.storePath`,
  `<T3 base dir>/userdata/statev2.sqlite`), opened read-only for each request with `node:sqlite`,
  where Rust read `devices` in `<data dir>/wonder.sqlite3`. The supervisor that constructs `Rescue`
  names the file.
- `host-installation-id` in the data folder, as Rust.
- The daemon's log, `<log dir>/wonderd.jsonl`, as Rust.

## The supervisor

`tests/oracle/rescue/*.jsonl` are `supervised` scenarios (`tests/oracle/tools/host.ts`): the driver
starts `cupola start --foreground` beside the host (`cupola/oracle-replay/bin/cupola`, which runs
`cupola/cli`), pairs a phone over the home network route, and talks to the recovery listener on the
port after it. The CLI's supervisor (`cupola/cli/src/supervisor.ts`) builds `Rescue` over `Shared`,
serves it through the `lan` module's TLS listener (`Lan.spawn`), polls the `Watchdog`, restarts the
daemon on `Shared.takeRestartRequest()`, and writes `<data>/logs/wonderd.jsonl` from the daemon's
output, which `rescue/diagnostics` reads.

## Rust tests

Ported under their names (29): wonder-api `rescue.rs` 2 of 2; `rescue.rs` 14 of 14 (the
`rescue_answers_match_the_protocol_schemas` check uses host-status's `validateHttpContract`, which
gained `maxItems`); `triage_redaction.rs` 9 of 9; `logging.rs` `redacts_sensitive_nested_fields`,
`redacts_log_lines_for_a_phone`; `headless/rescue.rs` `rescue_watchdog_waits_out_startup_before_counting_failures`,
`rescue_watchdog_ignores_a_ready_route_that_says_503`.

The six that run the whole supervisor (`rescue_serves_status_while_the_daemon_is_down_and_restarts_it`,
`rescue_restart_replaces_a_running_daemon_and_is_rate_limited`,
`rescue_watchdog_replaces_a_stopped_daemon`, `rescue_watchdog_replaces_a_daemon_that_never_answers`,
`rescue_wedged_daemon_counts_toward_giving_up`,
`rescue_without_a_restart_policy_a_wedged_daemon_ends_the_host`) are ported with it, in
`cupola/cli/test/rescue.test.ts`.

## Differences

- `redact_text` and `addresses` would panic in Rust on a slice inside a multi-byte character or
  inside an address already replaced; the port carries on at the character boundary.
- `(?i)` uses JavaScript's Unicode simple case folding, which can differ from Rust's on rare
  non-ASCII names.
- The probe's deadline is one timer over connect, write and read, as Rust's `deadline`.
