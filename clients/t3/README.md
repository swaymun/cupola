# Cupola's fork of T3 Code's server

T3 Code (MIT, https://github.com/pingdotgg/t3code) unchanged in `upstream/`, and Cupola's code beside it in
`cupola/`. What is imported, what is left out and why: [UPSTREAM.md](UPSTREAM.md).

| Path | What it is |
| --- | --- |
| `upstream/` | T3 Code at the commit in `upstream.json`, byte-identical. Never edited in place. |
| `cupola/server/` | Our entry point. Starts T3's server from T3's own Layers: desktop mode, `127.0.0.1`, a free port, a data directory we pass; T3's cloud, hosted relay, sign-in and telemetry off. |
| `cupola/modules/<group>/` | One package per Rust host route group being ported, each with `module.json` (`ported`, methods, routes, Rust sources, oracle). The server takes its list from the generated `cupola/server/src/modules.generated.ts` (`scripts/generate-modules.ts`). How to port: [PORTING.md](PORTING.md). |
| `cupola/oracle-replay/` | The differential harness every host change lands through: replays `tests/oracle` (golden recordings of the retired Rust host) against our entry and gates ported groups. [README](cupola/oracle-replay/README.md). |
| `patches/`, `edits/` | Unavoidable edits to upstream as patches, each with a note. One: the web app's right panel accepts registered surfaces (Cupola for Chrome's computer view). |
| `check.sh` | The one check a land runs. `bash clients/t3/check.sh --help` lists its steps. |
| `scripts/` | `import-upstream.ts` (import and integrity), `generate-workspace.ts` and `regenerate.sh` (the generated root files), `generate-modules.ts` (the module registry), `test-report.ts` (judges test results), `toolchain.sh` (pinned Node and pnpm). |
| `known-failures.json` | Upstream tests that cannot pass in our environment, with the exact error and reason. |
| `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `toolchain.json`, `UPSTREAM.md`, `upstream.manifest` | Generated. Do not edit. |

## Run it

    source clients/t3/scripts/toolchain.sh && t3_use_toolchain clients/t3/toolchain.json   # pinned Node and pnpm
    (cd clients/t3 && pnpm install --frozen-lockfile)
    node clients/t3/cupola/server/src/main.ts --base-dir /tmp/cupola-t3-home

It prints `CUPOLA_SERVER_READY {json}` once it answers, and writes `<base-dir>/userdata/cupola-server.json`
(owner-only) with the same fields plus `bootstrapSecret`. A client signs in the way T3's desktop app does:

1. derive the bootstrap token from the secret (`@t3tools/shared/desktopBootstrapToken`);
2. `POST /oauth/token` (token exchange, form-encoded) for a bearer token;
3. `POST /api/auth/websocket-ticket/rpc` with the bearer token for a ticket;
4. open `/ws?orchestrationProtocol=2&wsTicket=<ticket>` and send RPC frames as JSON.

`cupola/server/test/harness.ts` is that client in 60 lines, and `check.sh` leaves a recorded exchange in
`.check/transcripts/server-getConfig.txt`. A parent process can instead pass T3's desktop bootstrap envelope
on a file descriptor (`--bootstrap-fd 3`); then the secret is the parent's and is not written anywhere.

The default data directory is `~/.cupola/t3` (or `CUPOLA_T3_HOME`). Tests always pass a throwaway.

## Check it

    bash clients/t3/check.sh

Frozen install, upstream integrity, the port hygiene gate (`scripts/check-port-hygiene`), typecheck, T3's own
server and package tests, our tests, and the oracle replay against our entry (`--target ts --gate`). On a land it
runs on a Boat box (`scripts/land`, group `t3`), never on the MacBook.

## Pull a newer T3

    scripts/t3-pull v0.1.10 --dry-run    # measure: files changed, patch conflicts, check result, time
    scripts/t3-pull v0.1.10              # do it; review and commit the result

Cupola follows T3 Code's stable releases only (`vX.Y.Z` tags).
