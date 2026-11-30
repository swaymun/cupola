// @effect-diagnostics nodeBuiltinImport:off -- TLS listeners, the system's interface list and X.509 are plain Node.
/**
 * The home network route: a TLS-only listener on each private address of this computer, so a
 * phone on the same network reaches the host directly.
 *
 * The certificate is self-signed by the host key. A phone trusts it by the pin it saved when it
 * paired (base64url SHA-256 of the SPKI), not by a CA. Loopback stays the host's main listener;
 * this module never binds a wildcard or a public address. A request that arrives here carries
 * `homeRoute`, so the auth middleware trusts exactly this listener's origin, and the pairing-link
 * reply, MCP and loopback-only routes are refused before the router sees them.
 *
 * Ported from crates/wonderd/src/lan.rs.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOs from "node:os";

import { HostKey } from "@cupola/api/protocol";
import { Http, Listener, Router } from "@cupola/module-rpc-core";
import { isTailscaleIpv4Address } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { type HostKeyFileError, loadOrCreateHostKey } from "@cupola/module-rpc-core/hostKey";

/** crates/wonderd/src/lan.rs DEFAULT_PORT */
export const DEFAULT_PORT = 3778;
/** crates/wonderd/src/lan.rs RESCAN_INTERVAL: interface changes are picked up by polling. */
export const RESCAN_INTERVAL_MS = 30_000;
/** crates/wonderd/src/lan.rs HANDSHAKE_TIMEOUT */
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * crates/wonderd/src/lan.rs HEADER_READ_TIMEOUT. hyper starts this timer whenever a connection
 * begins to wait for a request's head, so it also ends a kept-alive connection that stays idle.
 */
export const HEADER_READ_TIMEOUT_MS = 30_000;
/**
 * crates/wonderd/src/lan.rs MAX_CONNECTIONS. Open connections per home address. A phone needs a
 * handful; anyone else on the network can open sockets and hold them in the TLS handshake.
 */
export const MAX_CONNECTIONS = 128;

/**
 * crates/wonderd/src/lan.rs VIRTUAL_PREFIXES. Interface name prefixes of bridges, tunnels and
 * VPNs. A container bridge holds a private address, so a private range alone does not make a home
 * network.
 */
export const VIRTUAL_PREFIXES: ReadonlyArray<string> = [
  "lo",
  "docker",
  "br-",
  "veth",
  "lxdbr",
  "virbr",
  "vEthernet",
  "utun",
  "tailscale",
  "wg",
  "zt",
  "bridge",
  "awdl",
  "llw",
];

/** crates/wonderd/src/lan.rs Verdict: why an address is or is not a home network route. */
export type Verdict =
  | "Advertise"
  | "LoopbackOrLinkLocal"
  /** `100.64.0.0/10` and `fd7a:115c:a1e0::/48`: the Tailscale route owns these. */
  | "TailscaleRange"
  /** Never bind a public address. */
  | "Public"
  | "InterfaceDown"
  | "VirtualInterface";

/** `std::net::IpAddr`: 4 bytes of an IPv4 address or 16 of an IPv6 one. */
export interface IpAddr {
  readonly family: 4 | 6;
  readonly bytes: Uint8Array;
}

/** `Ipv4Addr::from_str`: four decimal parts up to 255, none with a leading zero. */
function parseIpv4(text: string): Uint8Array | undefined {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (parts === null) return undefined;
  const bytes = parts.slice(1).map(Number);
  const plain = parts.slice(1).every((part) => part === String(Number(part)));
  return plain && bytes.every((byte) => byte <= 255) ? Uint8Array.from(bytes) : undefined;
}

/** `Ipv6Addr::from_str`: eight 16-bit groups, `::` once, an IPv4 tail allowed; no zone, no brackets. */
function parseIpv6(text: string): Uint8Array | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (half: string): number[] | undefined => {
    if (half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [index, part] of parts.entries()) {
      if (part.includes(".")) {
        const v4 = index === parts.length - 1 ? parseIpv4(part) : undefined;
        if (v4 === undefined) return undefined;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        out.push(Number.parseInt(part, 16));
      } else {
        return undefined;
      }
    }
    return out;
  };
  const head = groupsOf(halves[0] ?? "");
  const tail = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  let groups: number[];
  if (halves.length === 1) {
    if (head.length !== 8) return undefined;
    groups = head;
  } else {
    if (head.length + tail.length > 7) return undefined;
    groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
  }
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    bytes[index * 2] = group >> 8;
    bytes[index * 2 + 1] = group & 0xff;
  }
  return bytes;
}

/** `IpAddr::from_str`; undefined for text that is not an address. */
export function parseIp(text: string): IpAddr | undefined {
  const v4 = parseIpv4(text);
  if (v4 !== undefined) return { family: 4, bytes: v4 };
  const v6 = parseIpv6(text);
  return v6 === undefined ? undefined : { family: 6, bytes: v6 };
}

/** `Ipv6Addr::segments` */
const segments = (ip: IpAddr): ReadonlyArray<number> =>
  Array.from({ length: 8 }, (_, index) => (ip.bytes[index * 2]! << 8) | ip.bytes[index * 2 + 1]!);

/** `impl Display for IpAddr`: dotted IPv4; IPv6 with its longest run of zero groups (the first of equals) as `::`. */
export function formatIp(ip: IpAddr): string {
  if (ip.family === 4) return ip.bytes.join(".");
  const groups = segments(ip);
  if (groups.every((group) => group === 0)) return "::";
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return "::1";
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `::ffff:${ip.bytes.subarray(12).join(".")}`;
  }
  let best = { start: -1, length: 0 };
  let current = { start: -1, length: 0 };
  for (const [index, group] of groups.entries()) {
    if (group !== 0) {
      current = { start: -1, length: 0 };
      continue;
    }
    current = current.length === 0 ? { start: index, length: 1 } : { start: current.start, length: current.length + 1 };
    if (current.length > best.length) best = current;
  }
  const hex = (part: ReadonlyArray<number>): string => part.map((group) => group.toString(16)).join(":");
  return best.length > 1
    ? `${hex(groups.slice(0, best.start))}::${hex(groups.slice(best.start + best.length))}`
    : hex(groups);
}

/** `Ord for IpAddr`: IPv4 before IPv6, each by its bytes. */
export function compareIp(left: IpAddr, right: IpAddr): number {
  if (left.family !== right.family) return left.family - right.family;
  for (const [index, byte] of left.bytes.entries()) {
    const difference = byte - right.bytes[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

/** crates/wonderd/src/lan.rs InterfaceAddress */
export interface InterfaceAddress {
  readonly name: string;
  readonly up: boolean;
  readonly ip: IpAddr;
}

/**
 * crates/wonderd/src/lan.rs tailscale_address: `100.64.0.0/10` and `fd7a:115c:a1e0::/48`, the ranges
 * the Tailscale route owns. IPv4 is T3's `isTailscaleIpv4Address`; T3 has no IPv6 check.
 */
export function tailscaleAddress(ip: IpAddr): boolean {
  if (ip.family === 4) return isTailscaleIpv4Address(ip.bytes.join("."));
  const s = segments(ip);
  return s[0] === 0xfd7a && s[1] === 0x115c && s[2] === 0xa1e0;
}

/** crates/wonderd/src/lan.rs classify */
export function classify(name: string, up: boolean, ip: IpAddr): Verdict {
  let loopbackOrLinkLocal: boolean;
  let isPrivate: boolean;
  if (ip.family === 4) {
    const [a, b] = [ip.bytes[0]!, ip.bytes[1]!];
    // `is_loopback() || is_link_local() || is_unspecified()`, then `is_private()`.
    loopbackOrLinkLocal = a === 127 || (a === 169 && b === 254) || ip.bytes.every((byte) => byte === 0);
    isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  } else {
    const s = segments(ip);
    const loopback = s.slice(0, 7).every((group) => group === 0) && s[7] === 1;
    // `is_unicast_link_local()` is `fe80::/10`.
    loopbackOrLinkLocal = loopback || (s[0]! & 0xffc0) === 0xfe80 || s.every((group) => group === 0);
    isPrivate = (s[0]! & 0xfe00) === 0xfc00;
  }
  if (loopbackOrLinkLocal) return "LoopbackOrLinkLocal";
  if (tailscaleAddress(ip)) return "TailscaleRange";
  if (!isPrivate) return "Public";
  if (!up) return "InterfaceDown";
  return VIRTUAL_PREFIXES.some((prefix) => name.startsWith(prefix)) ? "VirtualInterface" : "Advertise";
}

/** crates/wonderd/src/lan.rs home_addresses: the addresses to listen on, sorted and without duplicates. */
export function homeAddresses(interfaces: ReadonlyArray<InterfaceAddress>): ReadonlyArray<IpAddr> {
  const addresses = interfaces
    .filter((entry) => classify(entry.name, entry.up, entry.ip) === "Advertise")
    .map((entry) => entry.ip)
    .toSorted(compareIp);
  return addresses.filter((ip, index) => index === 0 || compareIp(addresses[index - 1]!, ip) !== 0);
}

/** crates/wonderd/src/lan.rs origin: `https://` and the socket address as Rust prints it. */
export function origin(ip: IpAddr, port: number): string {
  return ip.family === 4 ? `https://${formatIp(ip)}:${port}` : `https://[${formatIp(ip)}]:${port}`;
}

/** What `os.networkInterfaces()` returns, as far as it is read here. */
export type SystemInterfaces = Readonly<Record<string, ReadonlyArray<{ readonly address: string }> | undefined>>;

/**
 * The entries of the system's interface list. Node lists only interfaces that are up and running
 * (`IFF_UP` and `IFF_RUNNING` on macOS and Linux, `IfOperStatusUp` on Windows), under the name
 * the Rust host reads (the interface name; the adapter's friendly name on Windows), so every
 * entry is up. An address that does not read as one is left out.
 */
export function interfaceAddressesFrom(system: SystemInterfaces): ReadonlyArray<InterfaceAddress> {
  const entries: InterfaceAddress[] = [];
  for (const [name, addresses] of Object.entries(system)) {
    for (const address of addresses ?? []) {
      const ip = parseIp(address.address);
      if (ip !== undefined) entries.push({ name, up: true, ip });
    }
  }
  return entries;
}

/**
 * crates/wonderd/src/lan.rs interface_addresses (`getifaddrs` on Unix, `GetAdaptersAddresses` on
 * Windows): this computer's interface addresses, read through Node on every system.
 */
export function interfaceAddresses(): ReadonlyArray<InterfaceAddress> {
  return interfaceAddressesFrom(NodeOs.networkInterfaces());
}

/** crates/wonderd/src/lan.rs pkcs8_der: PKCS#8 for a P-256 key: the private scalar and its uncompressed public point. */
export function pkcs8Der(hostKey: HostKey): Uint8Array {
  const prefix = [
    0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
    0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x6d, 0x30, 0x6b, 0x02, 0x01, 0x01, 0x04, 0x20,
  ];
  const publicKeyTag = [0xa1, 0x44, 0x03, 0x42, 0x00];
  const spki = hostKey.publicKeySpki();
  const point = spki.subarray(spki.length - 65);
  return Uint8Array.from([...prefix, ...hostKey.toSecretBytes(), ...publicKeyTag, ...point]);
}

/** One DER element: its tag, its length and its content. */
function der(tag: number, ...content: ReadonlyArray<Uint8Array>): Buffer {
  const body = Buffer.concat(content);
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const ascii = (text: string): Buffer => Buffer.from(text, "latin1");

/** `ecdsa-with-SHA256` (1.2.840.10045.4.3.2) as an AlgorithmIdentifier. */
const ECDSA_WITH_SHA256 = der(0x30, der(0x06, Buffer.from([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])));

/**
 * The certificate rcgen 0.13 writes for `CertificateParams::default()` with the common name
 * "Wonder": version 3, a serial from the key's hash, valid from 1975 to 4096, no extensions.
 */
function selfSignedCertificate(hostKey: HostKey, privateKey: NodeCrypto.KeyObject): Buffer {
  const spki = hostKey.publicKeySpki();
  const serial = NodeCrypto.createHash("sha256").update(spki.subarray(spki.length - 65)).digest().subarray(0, 20);
  serial[0] = serial[0]! & 0x7f;
  let significant = 0;
  // DER: no leading zero byte unless the next one has its top bit set.
  while (significant < serial.length - 1 && serial[significant] === 0 && (serial[significant + 1]! & 0x80) === 0) significant += 1;
  const name = der(0x30, der(0x31, der(0x30, der(0x06, Buffer.from([0x55, 0x04, 0x03])), der(0x0c, ascii("Wonder")))));
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial.subarray(significant)),
    ECDSA_WITH_SHA256,
    name,
    der(0x30, der(0x17, ascii("750101000000Z")), der(0x18, ascii("40960101000000Z"))),
    name,
    spki,
  );
  const signature = NodeCrypto.sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  return der(0x30, tbs, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), signature));
}

const pem = (label: string, bytes: Uint8Array): string =>
  `-----BEGIN ${label}-----\n${(Buffer.from(bytes).toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;

/** What a listener presents: the host key and its one certificate. */
export interface TlsConfig {
  /** The certificate, DER. */
  readonly cert: Uint8Array;
  readonly certPem: string;
  readonly keyPem: string;
}

/**
 * crates/wonderd/src/lan.rs tls_config. A TLS 1.2/1.3 server config whose only certificate is
 * self-signed by the host key, so its SPKI hash is the host key pin. HTTP/1.1 only, which keeps
 * the event socket's WebSocket upgrade on the path phones already use.
 */
export function tlsConfig(hostKey: HostKey): Result.Result<TlsConfig, string> {
  try {
    const pkcs8 = pkcs8Der(hostKey);
    const privateKey = NodeCrypto.createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" });
    const cert = selfSignedCertificate(hostKey, privateKey);
    return Result.succeed({ cert: new Uint8Array(cert), certPem: pem("CERTIFICATE", cert), keyPem: pem("PRIVATE KEY", pkcs8) });
  } catch (cause) {
    return Result.fail(`host key: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/**
 * crates/wonderd/src/lan.rs home_route_allows. Phones use the API and the health checks over the
 * home network. The pairing-link reply, MCP and its OAuth endpoints, and loopback-only pairing
 * offers stay on Tailscale and loopback.
 */
export function homeRouteAllows(path: string): boolean {
  if (path === "/healthz" || path === "/readyz") return true;
  return (
    path.startsWith("/api/") &&
    !path.startsWith("/api/v1/mcp") &&
    !path.startsWith("/api/v1/pairing/offers") &&
    !path.startsWith("/api/v1/pairing/pending")
  );
}

/** The host's router for one request: `HostRouter.handle`. */
export type RouterHandle = (request: Http.HostRequest) => Effect.Effect<Http.HostResponse>;

/** crates/wonderd/src/lan.rs handle */
export function handle(router: RouterHandle, homeOrigin: string, request: Http.HostRequest): Effect.Effect<Http.HostResponse> {
  if (!homeRouteAllows(request.path)) return Effect.succeed(Http.status(404));
  if (Object.hasOwn(request.headers, "x-wonder-loopback-capability")) return Effect.succeed(Http.status(403));
  return router({ ...request, homeRoute: { origin: homeOrigin } });
}

/** A socket address: `std::net::SocketAddr`. */
export interface SocketAddress {
  readonly ip: IpAddr;
  readonly port: number;
}

/** One served address: where it is bound, and whether its listener has ended on its own. */
export interface Serving {
  readonly address: SocketAddress;
  /** `JoinHandle::is_finished` */
  readonly finished: () => boolean;
}

/**
 * crates/wonderd/src/lan.rs serve and serve_connection. Binds `address` and serves TLS on it in
 * the current scope; closing the scope stops accepting and ends every connection it accepted,
 * upgraded RPC sockets and connections still in their handshake included (Rust: `Stoppable`).
 *
 * A plain HTTP request or a client that rejects the pin ends in the handshake. Past
 * `MAX_CONNECTIONS` a new connection is closed at once; existing ones keep working.
 */
export const serve = Effect.fn("lan.serve")(function* (address: SocketAddress, tls: TlsConfig, router: RouterHandle) {
  const sockets = new Set<NodeNet.Socket>();
  let finished = false;
  let bound: NodeHttps.Server | undefined;
  const boundPort = (): number => {
    const at = bound?.address();
    return at !== null && typeof at === "object" ? at.port : address.port;
  };
  const createServer = (): NodeHttps.Server => {
    const server = NodeHttps.createServer({
      key: tls.keyPem,
      cert: tls.certPem,
      minVersion: "TLSv1.2",
      ALPNProtocols: ["http/1.1"],
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      headersTimeout: HEADER_READ_TIMEOUT_MS,
      keepAliveTimeout: HEADER_READ_TIMEOUT_MS,
      requestTimeout: 0,
    });
    server.maxConnections = MAX_CONNECTIONS;
    server.on("connection", (socket: NodeNet.Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.on("tlsClientError", (_error, socket) => socket.destroy());
    server.once("close", () => {
      finished = true;
    });
    bound = server;
    return server;
  };
  // Every request of this listener passes the home route's filter and carries its origin.
  const home = Router.HostRouter.of({
    add: Effect.fn("lan.home.add")(function* () {}),
    handle: Effect.fn("lan.home.handle")(function* (request: Http.HostRequest) {
      return yield* handle(router, origin(address.ip, boundPort()), request);
    }),
    trustedOrigins: Effect.succeed([]),
    routes: Effect.succeed([]),
  });
  const listening = yield* Listener.listen({ host: formatIp(address.ip), port: address.port }, { createServer }).pipe(
    Effect.provideService(Router.HostRouter, home),
  );
  // Runs before the listener's own release: connections still in the handshake end with it.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const socket of sockets) socket.destroy();
    }),
  );
  const serving: Serving = { address: { ip: address.ip, port: listening.port }, finished: () => finished };
  return serving;
});

/**
 * crates/wonderd/src/lan.rs HomeRoutes. The home network origins the listeners serve right now,
 * and the host key pin they present, so host status can tell a paired phone where else to reach
 * this computer. Empty while the route is off or nothing is bound.
 */
export class HomeRoutes {
  #origins: ReadonlyArray<string> = [];
  #hostKeyPin: string | undefined;

  /** The origins answering now, in address order. */
  origins(): ReadonlyArray<string> {
    return this.#origins;
  }

  /** The pin of the key the listeners present, while any listener runs. */
  hostKeyPin(): string | undefined {
    return this.#origins.length === 0 ? undefined : this.#hostKeyPin;
  }

  set(origins: ReadonlyArray<string>, hostKeyPin: string | undefined): void {
    this.#origins = [...origins];
    this.#hostKeyPin = hostKeyPin;
  }

  /** crates/wonderd/src/lan.rs HomeRoutes::serving (tests) */
  static serving(origins: ReadonlyArray<string>, hostKeyPin: string): HomeRoutes {
    const routes = new HomeRoutes();
    routes.set(origins, hostKeyPin);
    return routes;
  }
}

/** crates/wonderd/src/lan.rs BoundListener */
export interface BoundListener {
  readonly address: SocketAddress;
  readonly finished: () => boolean;
  /** Closing it is `task.abort()`. */
  readonly scope: Scope.Closeable;
}

/** crates/wonderd/src/lan.rs Listeners: one listener per home address. `close` stops them all (Rust: `Drop`). */
export class Listeners {
  port: number;
  readonly published: HomeRoutes;
  readonly hostKeyPin: string;
  readonly tls: TlsConfig;
  readonly router: RouterHandle;
  /** By address as text. */
  readonly running = new Map<string, BoundListener>();
  /** The last bind error per address, so a busy port is logged once, not every scan. */
  readonly failed = new Map<string, string>();

  constructor(options: {
    readonly port: number;
    readonly published: HomeRoutes;
    readonly hostKeyPin: string;
    readonly tls: TlsConfig;
    readonly router: RouterHandle;
  }) {
    this.port = options.port;
    this.published = options.published;
    this.hostKeyPin = options.hostKeyPin;
    this.tls = options.tls;
    this.router = options.router;
  }

  /** crates/wonderd/src/lan.rs Listeners::reconcile: stops listeners whose address is gone and binds new addresses. */
  readonly reconcile = (wanted: ReadonlyArray<IpAddr>): Effect.Effect<void> => {
    const self = this;
    return Effect.uninterruptible(
      Effect.gen(function* () {
        const wantedNames = wanted.map(formatIp);
        const stale = [...self.running].filter(([name, listener]) => !wantedNames.includes(name) || listener.finished());
        for (const [name, listener] of stale) {
          self.running.delete(name);
          yield* Scope.close(listener.scope, Exit.void);
          yield* self.log("Info", "home_route_stopped", listener.address, undefined);
        }
        for (const name of [...self.failed.keys()]) {
          if (!wantedNames.includes(name)) self.failed.delete(name);
        }
        for (const ip of wanted) {
          const name = formatIp(ip);
          if (self.running.has(name)) continue;
          const scope = yield* Scope.make();
          const bound = yield* Effect.result(serve({ ip, port: self.port }, self.tls, self.router).pipe(Scope.provide(scope)));
          if (Result.isSuccess(bound)) {
            self.failed.delete(name);
            self.running.set(name, { ...bound.success, scope });
            yield* self.log("Info", "home_route_listening", bound.success.address, undefined);
          } else {
            yield* Scope.close(scope, Exit.void);
            const cause: unknown = bound.failure.cause;
            const error = cause instanceof Error ? cause.message : String(cause);
            if (self.failed.get(name) !== error) {
              yield* self.log("Warn", "home_route_bind_failed", { ip, port: self.port }, error);
              self.failed.set(name, error);
            }
          }
        }
        const serving = [...self.running.values()]
          .map((listener) => listener.address)
          .toSorted((left, right) => compareIp(left.ip, right.ip) || left.port - right.port);
        self.published.set(
          serving.map((address) => origin(address.ip, address.port)),
          self.hostKeyPin,
        );
      }),
    );
  };

  /** crates/wonderd/src/lan.rs Listeners::log */
  private log(severity: "Info" | "Warn", event: string, address: SocketAddress, error: string | undefined): Effect.Effect<void> {
    const fields = { address: origin(address.ip, address.port).slice("https://".length), error: error ?? null };
    return (severity === "Warn" ? Effect.logWarning(event) : Effect.logInfo(event)).pipe(Effect.annotateLogs(fields));
  }

  /** crates/wonderd/src/lan.rs `impl Drop for Listeners` */
  readonly close: Effect.Effect<void> = Effect.suspend(() => {
    const listeners = [...this.running.values()];
    this.running.clear();
    this.published.set([], undefined);
    return Effect.forEach(listeners, (listener) => Scope.close(listener.scope, Exit.void), { discard: true });
  });
}

/** crates/wonderd/src/lan.rs tls_config's `Err(String)`. */
export class TlsConfigError extends Schema.TaggedError<TlsConfigError>()("TlsConfigError", {
  message: Schema.String,
}) {}

/** Why the home network route could not start. */
export type SpawnError = HostKeyFileError | TlsConfigError;

/**
 * crates/wonderd/src/lan.rs spawn. Starts the home network route on `port`: loads or creates the
 * host key, then keeps one listener on each home address, rescanning interfaces periodically.
 * Closing the scope stops every listener. `published` follows the addresses actually bound.
 */
export const spawn = Effect.fn("lan.spawn")(function* (
  router: RouterHandle,
  dataDir: string,
  port: number,
  published: HomeRoutes,
  addresses: () => ReadonlyArray<IpAddr> = () => homeAddresses(interfaceAddresses()),
) {
  const hostKey = yield* loadOrCreateHostKey(dataDir);
  const config = tlsConfig(hostKey);
  if (Result.isFailure(config)) return yield* new TlsConfigError({ message: config.failure });
  yield* Effect.logInfo("home_route_started").pipe(Effect.annotateLogs({ port, hostKeyPin: hostKey.pin() }));
  const listeners = new Listeners({ port, published, hostKeyPin: hostKey.pin(), tls: config.success, router });
  yield* Effect.addFinalizer(() => listeners.close);
  // The first scan is done before this returns, so a route that can be bound is published at once.
  yield* listeners.reconcile(addresses());
  yield* Effect.forkScoped(
    Effect.forever(Effect.sleep(RESCAN_INTERVAL_MS).pipe(Effect.andThen(Effect.suspend(() => listeners.reconcile(addresses()))))),
  );
});
