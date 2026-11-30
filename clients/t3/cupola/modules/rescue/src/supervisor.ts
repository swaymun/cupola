// @effect-diagnostics nodeBuiltinImport:off -- the endpoint's listener and the watchdog's probe are plain sockets.
// @effect-diagnostics globalTimers:off -- the probe's deadline runs on its own socket, outside any Effect.
/**
 * The supervisor's half of the recovery endpoint and its wedged-host watchdog.
 *
 * Ported from crates/wonderd/src/headless/rescue.rs. The supervisor outlives the host daemon, so it
 * also answers a paired phone when the daemon cannot: rescue.ts decides who may ask and what;
 * `Shared` is what the endpoint reads and the supervisor loop writes, `startEndpoint` serves it,
 * and `Watchdog` notices a daemon that is alive but no longer answering.
 *
 * The endpoint listens where the daemon's home network route does, on the port after it (3779 by
 * default), pinned to the same host key. That TLS listener is the `lan` group's (Rust:
 * `wonderd::lan::spawn`); until it is ported, `startEndpoint` serves plain HTTP on the address it
 * is given (Rust: `Bind::Plain`, which the supervisor tests use).
 */
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { State } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";

import type { RescueState, RescueStatus } from "./protocol.ts";
import type { Rescue, RescueHost } from "./rescue.ts";
import { MAX_BODY_BYTES } from "./rescue.ts";

/** crates/wonderd/src/headless/cli.rs DEFAULT_LAN_PORT */
export const DEFAULT_LAN_PORT = 3778;

/** crates/wonderd/src/headless/rescue.rs Shared: what the supervisor knows about the daemon. */
export class Shared implements RescueHost {
  #state: RescueState = "starting";
  #lastExit: string | null = null;
  #crashCount = 0;
  #restartRequested = false;

  /** `Shared::set_state`: a host that is stopping stays stopped. */
  setState(state: RescueState): void {
    if (this.#state !== "stopped") this.#state = state;
  }

  /** `Shared::record_exit`: why the daemon went away, and the crashes still counted against the limit. */
  recordExit(reason: string, crashCount: number): void {
    this.#lastExit = reason;
    this.#crashCount = Math.min(crashCount, 0xffff_ffff);
  }

  /** `Shared::take_restart_request`: true once per request, for the supervisor loop to act on. */
  takeRestartRequest(): boolean {
    const requested = this.#restartRequested;
    this.#restartRequested = false;
    return requested;
  }

  status(): RescueStatus {
    return {
      state: this.#state,
      lastExit: this.#lastExit,
      crashCount: this.#crashCount,
      version: State.RELEASE_VERSION,
    };
  }

  requestRestart(): RescueState {
    if (this.#state === "stopped") return "stopped";
    this.#restartRequested = true;
    this.#state = "starting";
    return this.#state;
  }
}

type Config = unknown;

const member = (value: Config, key: string): Config =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, Config>)[key]
    : undefined;

/** crates/wonderd/src/headless/main.rs listen_addr */
export const listenAddr = (config: Config): string => {
  const value = member(config, "listenAddr");
  return typeof value === "string" ? value : "127.0.0.1:3777";
};

/** crates/wonderd/src/headless/main.rs home_port */
export function homePort(config: Config, platform: NodeJS.Platform = process.platform): number | undefined {
  const home = member(config, "homeNetwork");
  if (home === undefined || home === null) return platform === "win32" ? undefined : DEFAULT_LAN_PORT;
  if (member(home, "enabled") !== true) return undefined;
  const port = member(home, "port");
  return typeof port === "number" && Number.isInteger(port) && port >= 0 && port <= 0xffff ? port : undefined;
}

/** crates/wonderd/src/headless/rescue.rs port: the one after the home network port. */
export function port(config: Config, platform: NodeJS.Platform = process.platform): number | undefined {
  const home = homePort(config, platform);
  return home === undefined || home + 1 > 0xffff ? undefined : home + 1;
}

/** crates/wonderd/src/headless/rescue.rs WatchdogPolicy: how a daemon that stops answering is recognized. */
export interface WatchdogPolicy {
  /** Time between the starts of two probes; zero turns the watchdog off. */
  readonly intervalMs: number;
  /** How long one probe may take. */
  readonly timeoutMs: number;
  /** Consecutive failed probes that make a wedged daemon. */
  readonly failures: number;
  /** Failures in this long after a start, before the daemon first answered, are not counted. */
  readonly startupGraceMs: number;
}

export const WATCHDOG_OFF: WatchdogPolicy = { intervalMs: 0, timeoutMs: 0, failures: 0, startupGraceMs: 0 };
/** Three failed probes ten seconds apart, two minutes of startup. */
export const WATCHDOG_HOST: WatchdogPolicy = {
  intervalMs: 10_000,
  timeoutMs: 5_000,
  failures: 3,
  startupGraceMs: 120_000,
};

/** `Answering`: the daemon answered for the first time since it started. `Wedged`: it failed `failures` probes in a row. */
export type WatchdogEvent = "answering" | "wedged";

export interface ProbeAddress {
  readonly host: string;
  readonly port: number;
}

/** `listen_addr(config).to_socket_addrs()`: a literal `host:port` (a bracketed IPv6 host included). */
function socketAddress(text: string): ProbeAddress | undefined {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(text);
  if (match === null) return undefined;
  const portNumber = Number(match[3]);
  if (portNumber > 0xffff) return undefined;
  const host = match[1] ?? match[2] ?? "";
  return NodeNet.isIP(host) === 0 && host !== "localhost" ? undefined : { host, port: portNumber };
}

/**
 * crates/wonderd/src/headless/rescue.rs Watchdog. Probes the daemon's liveness route (`/healthz`,
 * which answers while the daemon runs even when its readiness route says 503 during recovery),
 * one probe at a time, so a daemon that never answers cannot hold the supervisor loop. Times are
 * milliseconds on the caller's monotonic clock.
 */
export class Watchdog {
  readonly #policy: WatchdogPolicy;
  readonly #address: ProbeAddress | undefined;
  #started: number;
  #answered = false;
  #failed = 0;
  #nextProbe: number;
  #probe: { result: boolean | undefined; readonly done: Promise<void> } | undefined;

  constructor(policy: WatchdogPolicy, config: Config, now: number) {
    this.#policy = policy;
    this.#address = socketAddress(listenAddr(config));
    this.#started = now;
    this.#nextProbe = now;
  }

  /** The probe in flight, for a caller that wants to wait for it (Rust: the probe thread). */
  get probeInFlight(): Promise<void> | undefined {
    return this.#probe?.done;
  }

  #enabled(): boolean {
    return this.#policy.intervalMs !== 0 && this.#address !== undefined;
  }

  /** `Watchdog::restarted`: a new daemon was started at `now`. */
  restarted(now: number): void {
    this.#started = now;
    this.#answered = false;
    this.#failed = 0;
    this.#probe = undefined;
    this.#nextProbe = now + Math.min(this.#policy.intervalMs, 1000);
  }

  /** `Watchdog::failing`: whether the daemon missed a probe since it last answered. */
  failing(): boolean {
    return this.#failed > 0;
  }

  /** `Watchdog::poll` */
  poll(now: number): WatchdogEvent | undefined {
    if (!this.#enabled()) return undefined;
    const inFlight = this.#probe;
    if (inFlight !== undefined) {
      if (inFlight.result === undefined) return undefined;
      const healthy = inFlight.result;
      this.#probe = undefined;
      if (healthy) {
        this.#failed = 0;
        if (!this.#answered) {
          this.#answered = true;
          return "answering";
        }
      } else if (this.#answered || now - this.#started >= this.#policy.startupGraceMs) {
        this.#failed += 1;
        if (this.#failed >= this.#policy.failures) return "wedged";
      }
      return undefined;
    }
    if (now >= this.#nextProbe) {
      this.#nextProbe = now + this.#policy.intervalMs;
      const started: { result: boolean | undefined; done: Promise<void> } = { result: undefined, done: Promise.resolve() };
      started.done = probe(this.#address!, this.#policy.timeoutMs).then((healthy) => {
        started.result = healthy;
      });
      this.#probe = started;
    }
    return undefined;
  }
}

/**
 * crates/wonderd/src/headless/rescue.rs probe: true when `address` answers `GET /healthz` with a
 * 2xx status within `timeoutMs`.
 */
export function probe(address: ProbeAddress, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let head = Buffer.alloc(0);
    let settled = false;
    const finish = (healthy: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(healthy);
    };
    const socket = NodeNet.connect({ host: address.host, port: address.port });
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    socket.once("connect", () => {
      socket.write("GET /healthz HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    });
    socket.on("data", (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      // "HTTP/1.1 200"
      if (head.length >= 12) finish(head.subarray(0, 7).toString("latin1") === "HTTP/1." && head[9] === 0x32);
    });
    socket.once("end", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** A running endpoint; `close` stops its listener (Rust: dropping `Endpoint`). */
export interface Endpoint {
  readonly port: number;
  readonly close: () => Promise<void>;
}

/**
 * crates/wonderd/src/headless/rescue.rs Endpoint::start with `Bind::Plain`: serves `rescue` on
 * `host:port` (0 for any free port) and resolves once it listens.
 */
export function startEndpoint(rescue: Rescue, host: string, listenPort: number): Promise<Endpoint> {
  const server = NodeHttp.createServer((incoming, outgoing) => {
    const chunks: Array<Buffer> = [];
    let length = 0;
    incoming.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    incoming.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") headers[name] = value;
        else if (Array.isArray(value) && value[0] !== undefined) headers[name] = value[0];
      }
      const url = incoming.url ?? "/";
      const question = url.indexOf("?");
      const request = {
        method: (incoming.method ?? "GET").toUpperCase(),
        path: question < 0 ? url : url.slice(0, question),
        headers,
        body: new Uint8Array(Buffer.concat(chunks)),
        ...(length > MAX_BODY_BYTES ? { bodyTooLarge: true } : {}),
      };
      void Effect.runPromise(rescue.handle(request)).then((response) => {
        outgoing.writeHead(response.status, response.headers.map(([name, value]) => [name, value]).flat());
        outgoing.end(Buffer.from(response.body));
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, host, () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address !== null ? address.port : listenPort,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
