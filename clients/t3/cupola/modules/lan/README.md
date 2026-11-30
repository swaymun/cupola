# lan

Owns the home-network route: a TLS listener on each private address, certificate self-signed by the
host key, pinned by SPKI. Ported from `crates/wonderd/src/lan.rs`; see [PORTING.md](../../../PORTING.md).
Verify with `bash clients/t3/check.sh` against `tests/oracle/lan/` and `tests/oracle/crypto/host-proof.json`.

| File | What |
| --- | --- |
| `../rpc-core/src/hostKey.ts` | The host key file (`HOST_KEY_FILE`, `load_or_create_host_key`, `host_key`). It lives in rpc-core, which reads it for the sealed handshake and host proofs; `index.ts` re-exports it as `HostKeyFile`. |
| `src/lan.ts` | The classifier (`classify`, `home_addresses`, `origin`), the interface list, `pkcs8_der`, `tls_config` and the certificate, the route filter (`home_route_allows`, `handle`), the listener (`serve`), `HomeRoutes`, `Listeners` and `spawn`. |
| `src/index.ts` | `layer`: starts the route when `WONDER_LAN_PORT` is set (`main.rs`). `layerHomeRoutes`: the host's `HomeRoutes` seam, which host status and home pairing offers read. `layerWith(options)` for tests. |

A listener is `rpc-core`'s own (`Listener.listen` with `createServer`: the same request and socket
code as loopback) on Node's TLS server, with a router in front that applies the home route's filter
and marks each request with the listener's origin (`homeRoute`).

## Differences from Rust

- **Interface addresses come from Node on every system** (`os.networkInterfaces()`), where Rust calls
  `getifaddrs` (macOS, Linux) and `GetAdaptersAddresses` (Windows). Node lists only interfaces that
  are up and running, which is Rust's `up`, under the same names (the adapter's friendly name on
  Windows). **Windows:** Rust leaves out adapters of type tunnel and software loopback before it
  looks at their addresses; Node does not say an adapter's type, so such an adapter is left out only
  by its address (loopback, link-local, public, Tailscale's ranges) or its name
  (`VIRTUAL_PREFIXES`). A tunnel adapter that holds a private address and has an unlisted name
  would get a listener here and not in Rust. This has not been run on Windows.
- **The certificate is built here** (rcgen has no Node counterpart): the same subject (`CN=Wonder`),
  validity (1975 to 4096), serial rule and no extensions as rcgen's defaults, signed by the host key.
  Its bytes are not rcgen's; a phone checks only the key's pin.
- **TLS is Node's (OpenSSL), not rustls**: TLS 1.2 and 1.3, ALPN `http/1.1`, 10 seconds for the
  handshake, 30 seconds for a request's headers. The cipher suites offered are OpenSSL's defaults.
- **Timeouts.** hyper's 30-second header timer (1.11.1, `proto/h1/conn.rs` `poll_read_head`) starts
  whenever a connection waits for a request's head, so it also closes a kept-alive connection idle
  for 30 seconds; Node gets the same from `headersTimeout` and `keepAliveTimeout`, both 30 seconds.
- **A loopback-capability header whose value is not visible ASCII** is refused with 403 by Rust
  (`contains_key`); here such a header is not seen at all (`rpc-core`'s listener drops it), so the
  request goes on as one without the header. It gains nothing: the capability is not honored.
- **The connection cap is `net.Server.maxConnections`** (128): a connection past it is closed at once,
  as in Rust.
- **The first scan is done before the module's layer finishes**, so a route that can be bound is in
  host status from the host's first answer; Rust's first scan runs just after it starts listening.
- **Log lines** (`home_route_*`) are Effect log lines, not the JSONL log.
- `HostKeyFileError` stands for `io::Error`: `kind` is `InvalidData` for a damaged key file and `Io`
  for everything else, whose `message` is Node's (`ENOENT: no such file or directory, ...`), not Rust's
  (`No such file or directory (os error 2)`).
- The new key is published with a hard link and the temporary name is then removed. Rust's `tempfile`
  renames without replacing where the system can and links otherwise; both refuse to replace a file.
- `host_key` is `load_or_create_host_key` itself: the file calls are asynchronous, so there is no
  blocking thread to move them to.

## Rust tests

`crates/wonderd/src/lan.rs` `mod tests` (14). Translated tests keep their Rust name.

| Rust test | Where it went |
| --- | --- |
| `classifier_matches_the_prototype_table` | `test/lan.test.ts` |
| `home_addresses_keep_only_advertised_ones_once` | `test/lan.test.ts` |
| `windows_adapters_preserve_addresses_state_and_exclude_tunnels` | `test/lan.test.ts`, as far as it applies: names, both families, the up state and incomplete addresses, read from Node's list. Not applicable: the adapter type (`IF_TYPE_TUNNEL`) and the native socket-address lengths, which Node does not expose (see above) |
| `host_key_is_created_private_and_kept` | `test/hostKey.test.ts` |
| `route_filter_keeps_pairing_page_mcp_and_loopback_routes_off_the_home_network` | `test/lan.test.ts` |
| `published_home_routes_follow_the_bound_listeners` | `test/lan.test.ts` |
| `held_connections_are_capped_and_released` | `test/lan.test.ts` (no 200 ms waits: the listener accepts in order, and the freed room is polled for) |
| `listener_serves_pinned_tls_only_and_tags_requests_with_its_origin` | `test/lan.test.ts` |
| `the_pairing_link_pin_verifies_the_host_proof_on_its_route_only` | `test/home.test.ts` (whole, through the TLS listener); its key-file half also in `test/hostKey.test.ts` and its proof route in `../host-status/test/status.test.ts` |
| `a_phone_signs_in_over_the_home_route_and_its_socket_ends_with_the_listener` | `test/home.test.ts` |
| `home_route_requests_trust_only_their_own_origin` | `test/home.test.ts` |
| `loopback_requests_present_only_their_own_routes_origin` | `../rpc-core/test/auth.test.ts`; its relay-address cases in `../rpc-core/test/relay.test.ts` |
| `the_cupola_extension_origin_is_trusted_only_where_it_is_needed` | `../rpc-core/test/auth.test.ts` (the middleware is in `rpc-core`), without its two relay-address cases |
| `extension_route_strings_and_configured_ids_are_exact` | `../rpc-core/test/auth.test.ts` |

`test/lan.test.ts` and `test/home.test.ts` also hold checks no Rust test has (how addresses read and
print, the certificate's fields, the module's own listeners from `WONDER_LAN_PORT`); they are named in
plain words, not as Rust tests.
