// @effect-diagnostics nodeBuiltinImport:off -- raw sockets against the listener, and the host key file.
/**
 * crates/wonderd/src/lan.rs `mod tests`: the classifier, the route filter and the TLS listener.
 * Each test keeps its Rust name. The tests that go through a whole host are in home.test.ts; the
 * host key file's are in hostKey.test.ts.
 */
import * as NodeNet from "node:net";
import * as NodeFs from "node:fs";

import { HostKey } from "@cupola/api/protocol";
import { Http } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as HostKeyFile from "@cupola/module-rpc-core/hostKey";
import * as Lan from "../src/lan.ts";
import { got, heldPort, httpsGet, ip, LOOPBACK, served, tcpConnect, tempDir, tlsOf, until } from "./helpers.ts";

const remove = (dir: string): void => NodeFs.rmSync(dir, { recursive: true, force: true });
const hostKeyIn = (dir: string): Promise<HostKey> => Effect.runPromise(HostKeyFile.loadOrCreateHostKey(dir));

describe("home network addresses (crates/wonderd/src/lan.rs)", () => {
  /**
   * The prototype's output on linux-build-host (`interfaces.py`, plan §3.1) plus the rules it states
   * but that VM had no example of.
   */
  it("classifier_matches_the_prototype_table", () => {
    const cases: ReadonlyArray<readonly [string, boolean, string, Lan.Verdict]> = [
      // Prototype rows, linux-build-host 2026-10-17.
      ["lo", true, "127.0.0.1", "LoopbackOrLinkLocal"],
      ["enp1s0", true, "144.202.10.15", "Public"],
      ["enp1s0", true, "fe80::5400:6ff:fedf:4d8d", "LoopbackOrLinkLocal"],
      ["tailscale0", true, "100.115.139.68", "TailscaleRange"],
      ["tailscale0", true, "fd7a:115c:a1e0::532c:8b45", "TailscaleRange"],
      ["lxdbr0", false, "10.29.161.1", "InterfaceDown"],
      ["lxdbr0", false, "fd42:42c5:e62d:e962::1", "InterfaceDown"],
      // The same bridge once it is up is still not a home network.
      ["lxdbr0", true, "10.29.161.1", "VirtualInterface"],
      // Home networks.
      ["en0", true, "192.168.1.20", "Advertise"],
      ["eth0", true, "10.0.0.5", "Advertise"],
      ["wlan0", true, "172.16.4.2", "Advertise"],
      ["wlp2s0", true, "172.31.255.254", "Advertise"],
      ["en0", true, "fd12:3456:789a::1", "Advertise"],
      ["en0", false, "192.168.1.20", "InterfaceDown"],
      // Range edges.
      ["en0", true, "172.32.0.1", "Public"],
      ["en0", true, "100.63.255.255", "Public"],
      ["en0", true, "100.64.0.1", "TailscaleRange"],
      ["en0", true, "100.127.255.255", "TailscaleRange"],
      ["en0", true, "100.128.0.1", "Public"],
      ["en0", true, "169.254.10.1", "LoopbackOrLinkLocal"],
      ["en0", true, "0.0.0.0", "LoopbackOrLinkLocal"],
      ["en0", true, "::", "LoopbackOrLinkLocal"],
      ["en0", true, "::1", "LoopbackOrLinkLocal"],
      ["en0", true, "2001:db8::1", "Public"],
      ["en0", true, "fd7a:115c:a1e1::1", "Advertise"],
      // Virtual interfaces with private addresses.
      ["docker0", true, "172.17.0.1", "VirtualInterface"],
      ["br-1a2b3c", true, "172.18.0.1", "VirtualInterface"],
      ["veth12ab", true, "10.1.0.1", "VirtualInterface"],
      ["virbr0", true, "192.168.122.1", "VirtualInterface"],
      ["vEthernet (WSL)", true, "172.20.0.1", "VirtualInterface"],
      ["utun3", true, "fd00::1", "VirtualInterface"],
      ["wg0", true, "10.8.0.1", "VirtualInterface"],
      ["zt7nnig26", true, "10.147.17.1", "VirtualInterface"],
      ["bridge100", true, "192.168.64.1", "VirtualInterface"],
      ["awdl0", true, "fd00::2", "VirtualInterface"],
      ["llw0", true, "fd00::3", "VirtualInterface"],
    ];
    for (const [name, up, address, expected] of cases) {
      assert.strictEqual(Lan.classify(name, up, ip(address)), expected, `${name} ${address} up=${up}`);
    }
  });

  it("home_addresses_keep_only_advertised_ones_once", () => {
    const entry = (name: string, up: boolean, address: string): Lan.InterfaceAddress => ({ name, up, ip: ip(address) });
    const addresses = Lan.homeAddresses([
      entry("enp1s0", true, "144.202.10.15"),
      entry("en0", true, "192.168.1.20"),
      entry("tailscale0", true, "100.115.139.68"),
      entry("en0", true, "fd12::1"),
      entry("en0", true, "192.168.1.20"),
      entry("docker0", true, "172.17.0.1"),
    ]);
    assert.deepStrictEqual(addresses.map(Lan.formatIp), ["192.168.1.20", "fd12::1"]);
    assert.strictEqual(Lan.origin(addresses[1]!, Lan.DEFAULT_PORT), "https://[fd12::1]:3778");
  });

  /**
   * The Rust test reads Windows' own adapter list (`GetAdaptersAddresses`); here every system's
   * list comes from Node (`os.networkInterfaces`), so this checks what is read from that: names
   * as they are (not ASCII only), both families, and that only complete addresses count. Node
   * lists only adapters that are up; the tunnel adapters Rust leaves out by type are not marked
   * in Node's list (README, "Differences from Rust").
   */
  it("windows_adapters_preserve_addresses_state_and_exclude_tunnels", () => {
    const v4 = { address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.168.1.20/24" } as const;
    const v6 = { address: "fd12::1234", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:01", internal: false, cidr: "fd12::1234/64", scopeid: 0 } as const;
    const read = Lan.interfaceAddressesFrom({ "Wi-Fi 日本語": [v4, v6] });
    const expected: ReadonlyArray<Lan.InterfaceAddress> = [
      { name: "Wi-Fi 日本語", up: true, ip: ip("192.168.1.20") },
      { name: "Wi-Fi 日本語", up: true, ip: ip("fd12::1234") },
    ];
    assert.deepStrictEqual(read, expected);
    assert.deepStrictEqual(Lan.homeAddresses(read).map(Lan.formatIp), ["192.168.1.20", "fd12::1234"]);
    // An adapter that is down is not in Node's list at all: nothing to advertise.
    assert.deepStrictEqual(Lan.homeAddresses(Lan.interfaceAddressesFrom({})), []);
    assert.deepStrictEqual(Lan.homeAddresses(Lan.interfaceAddressesFrom({ "Wi-Fi": undefined })), []);
    // An address that does not read as one is left out, as a truncated socket address is.
    assert.deepStrictEqual(Lan.interfaceAddressesFrom({ "Wi-Fi": [{ ...v4, address: "192.168.1" }, { ...v6, address: "" }] }), []);
    // The system's own list reads without failing, whatever this box has.
    for (const entry of Lan.interfaceAddresses()) assert.isTrue(entry.up && entry.name !== "");
  });

  it("route_filter_keeps_pairing_page_mcp_and_loopback_routes_off_the_home_network", () => {
    for (const allowed of ["/healthz", "/readyz", "/api/v1/host/status", "/api/v1/rpc", "/api/v1/pairing/claim", "/api/v1/pairing/session"]) {
      assert.isTrue(Lan.homeRouteAllows(allowed), allowed);
    }
    for (const refused of [
      "/",
      "/pair",
      "/pair/style.css",
      "/mcp",
      "/oauth/mcp/token",
      "/.well-known/oauth-authorization-server",
      "/api/v1/mcp/clients",
      "/api/v1/pairing/offers",
      "/api/v1/pairing/pending",
    ]) {
      assert.isFalse(Lan.homeRouteAllows(refused), refused);
    }
  });

  it("addresses read and print as Rust's `IpAddr` does", () => {
    for (const [text, printed] of [
      ["192.168.1.20", "192.168.1.20"],
      ["fd12:0:0:0:0:0:0:1", "fd12::1"],
      ["FD12::1", "fd12::1"],
      ["fd00:0:0:1:0:0:0:1", "fd00:0:0:1::1"],
      ["fd00:0:0:1:2:0:0:1", "fd00::1:2:0:0:1"],
      ["::ffff:10.0.0.1", "::ffff:10.0.0.1"],
      ["::", "::"],
    ] as const) {
      assert.strictEqual(Lan.formatIp(ip(text)), printed, text);
    }
    for (const bad of ["", "1.2.3", "1.2.3.256", "01.2.3.4", "fd12::1::2", "fd12::g", "fe80::1%eth0", "[fd12::1]"]) {
      assert.strictEqual(Lan.parseIp(bad), undefined, bad);
    }
    assert.strictEqual(Lan.origin(ip("10.0.0.5"), 3778), "https://10.0.0.5:3778");
    // IPv4 sorts before IPv6, each by its bytes.
    const sorted = Lan.homeAddresses(
      ["fd12::2", "192.168.1.3", "fd12::1", "10.0.0.9"].map((address) => ({ name: "en0", up: true, ip: ip(address) })),
    );
    assert.deepStrictEqual(sorted.map(Lan.formatIp), ["10.0.0.9", "192.168.1.3", "fd12::1", "fd12::2"]);
  });
});

describe("the home network listeners (crates/wonderd/src/lan.rs)", () => {
  /** Host status offers only the addresses actually bound, and nothing once the listeners stop. */
  it("published_home_routes_follow_the_bound_listeners", async () => {
    const dir = tempDir();
    const hostKey = await hostKeyIn(dir);
    const published = new Lan.HomeRoutes();
    const listeners = new Lan.Listeners({
      port: 0,
      published,
      hostKeyPin: hostKey.pin(),
      tls: tlsOf(hostKey),
      router: () => Effect.succeed(Http.status(404)),
    });
    const reconcile = (wanted: ReadonlyArray<Lan.IpAddr>): Promise<void> => Effect.runPromise(listeners.reconcile(wanted));
    try {
      await reconcile([LOOPBACK]);
      let address = listeners.running.get("127.0.0.1")?.address ?? assert.fail(JSON.stringify([...listeners.failed]));
      assert.notStrictEqual(address.port, 0);
      assert.deepStrictEqual(published.origins(), [Lan.origin(LOOPBACK, address.port)]);
      assert.strictEqual(published.hostKeyPin(), hostKey.pin());
      (await tcpConnect(address.port)).destroy();

      // A port another program holds is not offered.
      await reconcile([]);
      assert.deepStrictEqual(published.origins(), []);
      const taken = await heldPort();
      listeners.port = taken.port;
      await reconcile([LOOPBACK]);
      assert.deepStrictEqual(published.origins(), []);
      assert.strictEqual(published.hostKeyPin(), undefined);
      assert.strictEqual(listeners.failed.size, 1);
      await taken.release();

      // Each reconcile retries the same configured port after its owner releases it. The bound
      // socket, rather than a prior reservation, determines the published origin.
      await until(async () => {
        await reconcile([LOOPBACK]);
        assert.strictEqual(published.origins().length, 1, JSON.stringify([...listeners.failed]));
      });
      address = listeners.running.get("127.0.0.1")?.address ?? assert.fail("not running");
      assert.strictEqual(address.port, listeners.port);
      assert.deepStrictEqual(published.origins(), [Lan.origin(address.ip, address.port)]);
      (await tcpConnect(address.port)).destroy();
    } finally {
      await Effect.runPromise(listeners.close);
      remove(dir);
    }
    assert.deepStrictEqual(published.origins(), []);
    assert.strictEqual(published.hostKeyPin(), undefined);
  });

  /**
   * Sockets held open in the TLS handshake cannot exhaust the listener: past the cap new
   * connections close at once, and room comes back as the held ones end.
   */
  it("held_connections_are_capped_and_released", async () => {
    const dir = tempDir();
    const hostKey = await hostKeyIn(dir);
    const listener = await served(hostKey, (request) =>
      Effect.succeed(request.path === "/readyz" ? Http.text(200, "ok") : Http.status(404)),
    );
    try {
      const held: NodeNet.Socket[] = [];
      for (let index = 0; index < Lan.MAX_CONNECTIONS; index += 1) held.push(await tcpConnect(listener.port));
      // The listener accepts in order, so every held socket has its place before this one arrives.
      assert.isTrue(Result.isFailure(await httpsGet(listener.port, hostKey.pin(), "/readyz", undefined)), "a connection past the cap was served");
      for (const socket of held) socket.destroy();
      await until(async () => assert.strictEqual((await got(listener.port, hostKey.pin(), "/readyz")).status, 200));
    } finally {
      await listener.abort();
      remove(dir);
    }
  });

  it("listener_serves_pinned_tls_only_and_tags_requests_with_its_origin", async () => {
    const dir = tempDir();
    const hostKey = await hostKeyIn(dir);
    const listener = await served(hostKey, (request) =>
      Effect.succeed(
        request.path === "/api/v1/echo"
          ? Http.text(200, request.homeRoute?.origin ?? "no home route")
          : request.path === "/pair"
            ? Http.text(200, "pairing page")
            : Http.status(404),
      ),
    );
    try {
      const echoed = await got(listener.port, hostKey.pin(), "/api/v1/echo");
      assert.strictEqual(echoed.status, 200, echoed.reply);
      assert.isTrue(echoed.reply.endsWith(listener.origin), echoed.reply);

      assert.strictEqual((await got(listener.port, hostKey.pin(), "/pair")).status, 404);

      const impostor = HostKey.generate().pin();
      assert.isTrue(Result.isFailure(await httpsGet(listener.port, impostor, "/api/v1/echo", undefined)));

      // Plain HTTP gets no HTTP reply: the TLS handshake fails and the socket closes.
      const plain = await tcpConnect(listener.port);
      const reply = await new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        plain.on("data", (chunk: Buffer) => chunks.push(chunk));
        plain.once("close", () => resolve(Buffer.concat(chunks)));
        plain.write("GET /api/v1/echo HTTP/1.1\r\nHost: x\r\n\r\n");
      });
      assert.isFalse(reply.toString("latin1").startsWith("HTTP/"), reply.toString("latin1"));
    } finally {
      await listener.abort();
      remove(dir);
    }
  });

  it("the certificate is the host key's own, named and dated as the Rust host's", async () => {
    const hostKey = HostKey.generate();
    const tls = tlsOf(hostKey);
    const { X509Certificate } = await import("node:crypto");
    const certificate = new X509Certificate(tls.cert);
    assert.strictEqual(certificate.subject, "CN=Wonder");
    assert.strictEqual(certificate.issuer, "CN=Wonder");
    assert.isTrue(certificate.verify(certificate.publicKey), "self-signed by the host key");
    assert.deepStrictEqual(
      new Uint8Array(certificate.publicKey.export({ type: "spki", format: "der" })),
      hostKey.publicKeySpki(),
    );
    assert.strictEqual(certificate.validFromDate.toISOString(), "1975-01-01T00:00:00.000Z");
    assert.strictEqual(certificate.validToDate.toISOString(), "4096-01-01T00:00:00.000Z");
    assert.isFalse(certificate.ca);
  });
});
