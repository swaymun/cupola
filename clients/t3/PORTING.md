# Porting the Rust host into Cupola's server

Cupola's host features moved from Rust (`crates/wonderd`, with `crates/wonder-api` and `crates/wonder-store`)
into TypeScript beside T3 Code's server, and the Rust host is retired. What it answered is kept as fixed
recordings in `tests/oracle`: the port must answer every request with the same bytes, statuses and error
codes. The recordings cannot be made again; a deliberate change is a known difference or a lead's edit of
the recording.

Module READMEs, `module.json` files and test names cite the Rust sources they were ported from
(`crates/wonderd/src/…`). Those paths are in the repository's history, last at main `664cd4636`.

## Where the code goes

| Path | What it is |
| --- | --- |
| `cupola/modules/<group>/` | One package per route group, named by its canonical group id. A unit edits only its own folder. |
| `cupola/modules/<group>/module.json` | `ported`, the RPC methods and HTTP routes it owns, its Rust sources with line counts, its oracle folder. |
| `cupola/modules/<group>/src/index.ts` | Exports `layer`, the module's Effect Layer (empty until ported). |
| `cupola/server/src/modules.generated.ts` | The server's module list. **Generated**; never edit it. |
| `scripts/generate-modules.ts` | Writes the registry from `cupola/modules/*/module.json`; `--check` is check.sh's `registry` step. |
| `tests/oracle/<group>/` (repository root) | The group's recorded Rust behavior (fixed golden files), replayed against the port. |

The groups: `rpc-core sealed events http-bridge pairing devices lan relay host-status push presence
live-activity computer-sessions computer-signaling computer-screens computer-dock mac-dialogs simulators
secrets-store voice rescue host-update diagnostics`. Use these ids everywhere: module
folders, oracle folders, reports. Chat itself (threads, messages, queues, approvals, Projects) is T3's and
is not a module. Retired for T3's own services (owner, 2026-11-17): `secrets-vault` (T3's secret requests),
`usage` (`server.getUsageSummary`), `connected-apps` (`mcpApps.*`) and `dev-preview` (T3's streamed preview).
Retired for T3's own requests (owner, 2026-11-22, W18-PHONE-T3-RPC): `terminal` (T3's `terminal.*`) and
`settings` (`server.updateSettings`); their recordings stay under `tests/oracle/` until an oracle unit removes them.

After changing any `module.json` or adding a module folder:

    node clients/t3/scripts/generate-modules.ts

A new module folder, or a new dependency in a module's `package.json`, also changes the workspace lockfile:
run `bash clients/t3/scripts/regenerate.sh`. If `pnpm-lock.yaml` conflicts on a rebase, take main's copy and
rerun that script; never merge the lockfile by hand.

`module.json`'s `rust` list is where the Rust code was measured when the module was created (`count` is
`wc -l` of the file, or `end - start + 1` of `lines`). Several groups share `lib.rs`, `rpc/` and
`computer_sessions.rs`; the ranges name the handlers, not every helper they call. Read the callers.

## Port faithfully first, idiomatic later

1. **Same behavior before better behavior.** Reproduce the Rust host's wire behavior exactly, including
   its quirks, refusals and odd status codes. A behavior you think is a bug is ported as is and written down
   in the module's README under "Known Rust quirks"; changing it is a separate unit after the port lands,
   with the owner's agreement if a client can see it.
2. **One Rust function, one TypeScript function**, with the same name in camelCase and a comment naming the
   Rust source (`// crates/wonderd/src/lib.rs revoke_device`). Restructure only after the oracle passes.
3. **Port the Rust tests too.** Each `#[test]` in the module's sources becomes a test in
   `cupola/modules/<group>/test/`, with the same name, unless it tests something the port does not have
   (say so in the README).

## Rust to TypeScript

| Rust | TypeScript (Effect, as T3 uses it) |
| --- | --- |
| `Result<T, E>` | `Effect.Effect<T, E>` with typed errors: one `Schema.TaggedError` class per error kind (T3: `serverRuntimeStartup.ts`), never `throw` for an expected failure. `?` is `yield*`. |
| `Option<T>` | `Option.Option<T>` inside the module; at a JSON boundary, whatever the Rust serde attribute produces (see serde below). |
| `u8`–`u32`, `i8`–`i32`, `usize` counts | `number`, with the range checked where the value enters (`Schema.Int.check(...)`). |
| `u64`, `i64` | `number` only if the value can never exceed 2^53 − 1 (timestamps in ms, byte sizes of real files); otherwise `bigint`. **Any `u64` on the wire is checked**: decode it with a Schema that rejects values above `Number.MAX_SAFE_INTEGER` or decodes to `bigint`, and test the boundary. Counters and offsets that only grow (terminal offsets, event cursors, nonces) are `bigint` or checked. |
| Arithmetic that panics or wraps in Rust (`checked_add`, `saturating_sub`, `wrapping_*`, debug overflow) | The same operation explicitly: a check that fails, `Math.max(0, …)`, or `BigInt.asUintN(64, …)`. JavaScript never overflows; it loses precision silently. |
| `Drop`, guards, `scopeguard` | `Effect.acquireRelease` in a `Scope`, or `Effect.ensuring` / `Effect.onExit`. Never a bare `try/finally` around `yield*`. |
| `tokio::spawn`, background tasks | Effect fibers: `Effect.forkScoped` tied to the module Layer's scope (T3: `serverRuntimeStartup.ts`), so they stop with the server. `JoinHandle::abort` is `Fiber.interrupt`. |
| `tokio::sync::Mutex`, `RwLock` | `Semaphore.make(1)` (`effect/Semaphore`) or a `SynchronizedRef`; keep the same critical section. |
| `broadcast`, `watch`, `mpsc` | `PubSub`, `SubscriptionRef`, `Queue` (bounded with the Rust capacity and the same full-queue behavior). |
| `tokio::time::timeout`, `sleep`, intervals | `Effect.timeout`, `Effect.sleep`, `Schedule`; tests use `TestClock`, never real sleeps. |
| `Arc<dyn Trait>` seams (key stores, clocks, process runners) | A `Context.Service` with a live `layer` and a test layer (T3: `processRunner.ts`). |
| `serde(rename_all = "camelCase")`, `rename` | Field names in the Schema exactly as on the wire; check them against the Rust struct, not the docs. |
| `serde(default)` | `Schema.optionalKey(...)` with the same default applied on decode; a missing field and `null` may differ (`Option<T>` accepts `null`, `#[serde(default)] T` does not). |
| `skip_serializing_if = "Option::is_none"` / `Vec::is_empty` | Omit the key on encode (`optionalKey`), do not write `null` or `[]`. |
| `deny_unknown_fields` | Decode with `{ onExcessProperty: "error" }` (T3: `cli/managedChatGptToken.ts`); without the attribute, unknown fields are ignored, as serde does. |
| `serde(untagged)`, `tag = "type"`, `flatten` | Unions in the same order serde tries them; `flatten` fields at the top level. |
| Error responses (`api_error(StatusCode, "code", ...)`) | The same HTTP status and the same `error` code string, through one mapping function per module from its tagged errors. RPC errors use the codes in [RPC.md "Errors"](../../docs/protocol/RPC.md#errors). An unexpected defect is the Rust host's generic internal error, never a stack trace. |

Follow T3's conventions as used in `upstream/apps/server/src`: a service is `class X extends
Context.Service<...>` with `export const layer = Layer.effect(X, make())`; errors are
`Schema.TaggedError`; HTTP routes are `HttpApiBuilder.group` (`project/http.ts`) or `HttpRouter.add`
(`http.ts`) for raw routes and sockets; RPC is `effect/rpc` `RpcGroup` / `RpcServer` (`ws.ts`); module
imports are namespace imports (`import * as Effect from "effect/Effect"`). Import T3's code from the
workspace (`t3/src/...`, `@t3tools/*`); never copy it into a module.

## Traps

- **UTF-8 vs UTF-16 lengths.** Rust `str::len()` is bytes; JavaScript `string.length` is UTF-16 code units.
  Every length limit, truncation (`MAX_*`), offset and slice must use `Buffer.byteLength` /
  `TextEncoder`, and must not split a character where Rust would have refused or truncated at a char
  boundary (`is_char_boundary`, `floor_char_boundary`). `chars().count()` is code points (`[...s].length`).
- **Map iteration order.** `HashMap` order is random, `BTreeMap` is sorted, JavaScript `Map` and objects
  keep insertion order (and objects put integer-like keys first). Where the Rust output is sorted, sort
  explicitly; where Rust used `HashMap`, the oracle compares unordered; never rely on accident.
- **`||` vs `unwrap_or` on empty strings.** `Option<String>::unwrap_or(d)` keeps `Some("")`; `value || d`
  replaces `""`, `0` and `false`. Use `??` for `unwrap_or`; use `||` only where Rust has
  `.filter(|s| !s.is_empty())`. The same for `unwrap_or_default`.
- **Integer overflow and precision.** See the table: `u64` above 2^53, `as` casts that truncate
  (`x as u32`), division rounding toward zero (`Math.trunc`), `%` on negatives.
- **Cleanup on error paths.** Rust's `Drop` runs on `?` and on panic. Every temporary file, child
  process, lock, socket and registration the Rust code drops on an early return must be released in the
  port on failure **and** on interruption: `acquireRelease`, not cleanup after the happy path.
- Also: `trim()` (Rust trims Unicode whitespace like JavaScript, but `trim_matches` does not), case
  folding (`to_lowercase` vs `toLowerCase` on non-ASCII), `Path` joins on Windows, timestamp units (ms vs
  s), base64 alphabet and padding (`URL_SAFE_NO_PAD`), constant-time comparisons for secrets.

## Proving a port

The oracle for a group is `tests/oracle/<group>/` (fixed recordings of the last Rust host), plus the
existing oracles listed in its `module.json` (`existingOracles`): the crypto vectors in
`tests/oracle/crypto/`, the extension's host specs in `clients/chrome/tests/browser/*-host.spec.ts`,
`tests/contracts/`, and `packages/protocol/`. A module's tests live in `cupola/modules/<group>/test/`;
give the module a `tsconfig.json`, `vite.config.ts` and `typecheck` / `test` scripts like `cupola/server`,
and `check.sh` runs them (its `typecheck` and `cupola` steps cover `cupola/*` and `cupola/modules/*`).
Every test timeout is at least 10000 ms; no bare sleeps.

## Flipping `ported: true`

A unit sets `"ported": true` in its own `module.json`, reruns `node clients/t3/scripts/generate-modules.ts`
and commits both. Its land requires:

1. `bash clients/t3/check.sh` exits 0 at the head (registry current, typecheck, T3's tests, our tests).
2. The group's oracle replay passes against the TypeScript server with no unexplained differences; each
   accepted difference is listed in the module README with the reason.
3. Every RPC method and HTTP route in `module.json` is served, or listed as deliberately not ported with
   the owner's decision.
4. The Rust tests of its sources are ported (or each skipped one named with the reason).
5. No T3 cloud, hosted relay, hosted pairing, sign-in or telemetry is enabled or copied, and no upstream
   file is edited (an unavoidable change is a patch in `patches/` with a note in `edits/`).

Never weaken, skip or delete a test to get green. An upstream T3 test that cannot pass here goes in
`known-failures.json` with the exact error and reason.
