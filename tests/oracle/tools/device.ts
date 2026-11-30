// A paired device for the scripted driver, built on clients/chrome/link: it pairs the way the
// Cupola extension does (claim, owner confirmation, session) and talks inside the sealed channel.
import {
  actionTranscript,
  bodySha256Hex,
  DeviceIdentity,
  pairingClaimBody,
  parsePairingLink,
  SealedInitiator,
  signChallenge,
  verificationCode,
  type Challenge,
  type JsonValue,
  type SealedChannel,
} from "../../../clients/chrome/link/src/index.ts";
import * as Crypto from "node:crypto";
import * as Net from "node:net";
import * as Tls from "node:tls";

import { EXTENSION_ORIGIN, eventually, type Host, type HostAnswer, type Route } from "./host.ts";
import { BARRIER_HEADER, BARRIER_ID } from "./normalize.ts";
import { observing } from "./observe.ts";

/** The trusted origin a phone names on the main route (`WONDER_PUBLIC_ORIGIN` of the throwaway host). */
export const PUBLIC_ORIGIN = "https://oracle-host.invalid";

/**
 * The device's HTTP API as a phone calls it outside the sealed channel: the session cookie, the
 * route's origin and the CSRF token on every request.
 */
export function phone(host: Host, paired: Paired, route?: Route) {
  return (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<HostAnswer> =>
    host.plain(method, route === undefined ? path : `${route.base}${path}`, body, {
      ...(route === undefined ? { origin: PUBLIC_ORIGIN } : over(host, route)),
      cookie: `__Host-wonder_session=${paired.sessionToken}`,
      "x-wonder-csrf": paired.csrfToken,
      ...headers,
    });
}

/**
 * The headers of a request that arrives over `route`: its origin, and its address as `Host` where
 * the driver has to send the request somewhere else (the relay address, whose tunnel ends at
 * loopback).
 */
export function over(host: Host, route: Route, origin: string | null = route.origin): Record<string, string> {
  return {
    ...(origin === null ? {} : { origin }),
    ...(route.base === host.base ? { host: route.host } : {}),
  };
}

/**
 * Turns the relay on, as fixture setup (not recorded): the owner allows it, a paired phone hands
 * over its grant, and the stand-in relay service and `cloudflared` of this host (`relay: true`)
 * make it ready. From then on the host treats a request whose `Host` is the relay address as one
 * that came through the tunnel.
 */
export async function relayOn(host: Host, paired: Paired): Promise<NonNullable<Host["relay"]>> {
  const relay = host.relay;
  if (relay === undefined) throw new Error("This host has no relay service: start it with `relay: true`");
  const allowed = await host.setup("PUT", "/api/v1/relay/settings", { allowed: true });
  if (allowed.status !== 200) throw new Error(`relay settings: ${allowed.status} ${allowed.text}`);
  const body = { grant: relay.grant, label: relay.label };
  const enabled = await phone(host, paired)(
    "POST",
    "/api/v1/relay/enable",
    { ...body, ...(await signedAction(paired, "relay.enable", "/api/v1/relay/enable", body, "allowed")) },
    { [BARRIER_HEADER]: "1" },
  );
  if (enabled.status !== 200) throw new Error(`relay enable: ${enabled.status} ${enabled.text}`);
  await eventually("the relay to be ready", async () => {
    const view = (await host.setup("GET", "/api/v1/relay")).json as { state?: string; origin?: string } | null;
    return view?.state === "ready" && view.origin === relay.origin;
  });
  return relay;
}

/** The pin of the key a TLS listener presents: base64url SHA-256 of its certificate's public key (SPKI). */
export function pinOf(route: Route): Promise<string> {
  const url = new URL(route.base);
  return new Promise((resolve, reject) => {
    const socket = Tls.connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false }, () => {
      const certificate = socket.getPeerX509Certificate();
      socket.destroy();
      if (certificate === undefined) return reject(new Error("The listener presented no certificate"));
      const spki = certificate.publicKey.export({ type: "spki", format: "der" });
      resolve(Crypto.createHash("sha256").update(spki).digest("base64url"));
    });
    socket.on("error", reject);
  });
}

export interface Paired {
  readonly identity: DeviceIdentity;
  readonly deviceId: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly pin: string;
  readonly hostInstallationId: string;
}

/** The host refused to renew a session inside the sealed channel. */
export class RenewalRefused extends Error {}

export interface RpcAnswer {
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

/**
 * Pairs a new device: the owner offers, the device claims, the owner confirms, the device signs in.
 * With `home` (the home network route) the offer is a home offer and the device claims and signs
 * in on that listener, as a phone on the same Wi-Fi does; a supervised host has no other route.
 */
export async function pair(host: Host, about = { label: "Oracle browser", model: "Chrome" }, home?: Route): Promise<Paired> {
  const identity = await DeviceIdentity.generate();
  const offered = await host.owner("POST", "/api/v1/pairing/offers", home === undefined ? undefined : { route: "home" });
  const offer = offered.json as { readonly url?: string } | null;
  if (typeof offer?.url !== "string") throw new Error(`offer: ${offered.status} ${offered.text}`);
  const link = parsePairingLink(offer.url);
  if (link.hostKey === null) throw new Error("The pairing link names no host key");
  const headers = { origin: home?.origin ?? EXTENSION_ORIGIN };
  const plain = host.plain;
  host = home === undefined ? host : { ...host, plain: (method, path, body, given) => plain(method, `${home.base}${path}`, body, given) };
  const claim = await host.plain("POST", "/api/v1/pairing/claim", pairingClaimBody(link, identity, about), headers);
  if (claim.status !== 200) throw new Error(`claim: ${claim.status} ${claim.text}`);
  const { deviceId, challenge } = claim.json as { readonly deviceId: string; readonly challenge: Challenge };
  // Before the owner decides, the session route answers 409.
  await host.plain("POST", "/api/v1/pairing/session", await signChallenge(challenge, identity), headers);
  await host.owner("GET", "/api/v1/pairing/pending");
  const confirmed = await host.owner("POST", `/api/v1/pairing/pending/${deviceId}/confirm`, {
    code: await verificationCode(challenge),
  });
  if (confirmed.status >= 300) throw new Error(`confirm: ${confirmed.status} ${confirmed.text}`);
  const session = await host.plain(
    "POST",
    "/api/v1/pairing/session",
    await signChallenge(challenge, identity),
    headers,
  );
  if (session.status !== 200) throw new Error(`session: ${session.status} ${session.text}`);
  const signedIn = session.json as {
    readonly sessionToken: string;
    readonly csrfToken: string;
    readonly deviceId: string;
    readonly hostInstallationId: string;
  };
  return {
    identity,
    deviceId: signedIn.deviceId,
    sessionToken: signedIn.sessionToken,
    csrfToken: signedIn.csrfToken,
    pin: link.hostKey,
    hostInstallationId: signedIn.hostInstallationId,
  };
}

/** The signed fields of a consequential action (`wonder-action-v1`), as the phone sends them. */
export async function signedAction(
  paired: Paired,
  action: string,
  target: string,
  body: JsonValue,
  expectedState = "active",
): Promise<{ actionNonce: string; issuedAtMs: number; signature: string }> {
  const actionNonce = crypto.randomUUID();
  const issuedAtMs = Date.now();
  const signature = await paired.identity.sign(
    actionTranscript({
      action,
      target,
      bodySha256: await bodySha256Hex({ json: body }),
      actionNonce,
      sessionBinding: paired.csrfToken,
      deviceId: paired.deviceId,
      hostInstallationId: paired.hostInstallationId,
      issuedAtMs,
      expectedState,
    }),
  );
  return { actionNonce, issuedAtMs, signature };
}

type Frame = string | ArrayBuffer | null;

class Inbox {
  readonly #queue: Frame[] = [];
  #wake: (() => void) | undefined;
  push(frame: Frame) {
    this.#queue.push(frame);
    this.#wake?.();
  }
  async next(seconds = 20): Promise<Frame> {
    const deadline = Date.now() + seconds * 1000;
    while (this.#queue.length === 0) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("Timed out waiting for a frame");
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        setTimeout(resolve, left);
      });
      this.#wake = undefined;
    }
    return this.#queue.shift()!;
  }
}

export interface Notification {
  readonly method: string;
  readonly params: any;
}

/** One RPC connection: sealed as a device, or plain as the owner. Calls go one at a time. */
export class Connection {
  readonly notifications: Notification[] = [];
  #nextId = 1;
  #nextBarrier = 1;
  readonly #waiting = new Map<number | string, (answer: RpcAnswer) => void>();
  closed = false;
  /** Live `events.subscribe` subscriptions, and the highest event sequence they have delivered. */
  subscriptions = 0;
  deliveredSequence = 0;

  /** Every connection opened since the last `Connection.reset()`, so a scenario can close them all. */
  static readonly opened: Connection[] = [];
  static reset(): void {
    Connection.opened.length = 0;
  }

  private constructor(
    private readonly socket: WebSocket,
    private readonly sendText: (text: string) => void,
  ) {
    Connection.opened.push(this);
  }

  /** True once this side asked for the socket to close. */
  #closing = false;

  #send(text: string) {
    observing.current?.sent(this, text);
    this.sendText(text);
  }

  #receive(text: string) {
    observing.current?.received(this, text);
    const frame = JSON.parse(text) as { id?: number | string; method?: string; params?: unknown } & RpcAnswer;
    if (typeof frame.method === "string") {
      const params = frame.params as any;
      const events =
        frame.method === "event" ? [params?.event] : frame.method === "events.batch" ? (params?.events ?? []) : [];
      for (const event of events) {
        this.deliveredSequence = Math.max(this.deliveredSequence, Number(event?.sequence ?? 0));
      }
      if (frame.method === "events.ended") this.subscriptions -= 1;
      this.notifications.push({ method: frame.method, params: frame.params });
      return;
    }
    if (typeof frame.id === "number" || typeof frame.id === "string") {
      this.#waiting.get(frame.id)?.(frame);
      this.#waiting.delete(frame.id);
    }
  }

  static #socket(url: string, headers: Record<string, string>): Promise<{ socket: WebSocket; inbox: Inbox }> {
    // Bun's WebSocket takes request headers; a browser sets Origin itself. The home network
    // listener's certificate is self-signed by the host key, which the sealed handshake pins.
    const socket = new WebSocket(url, {
      headers,
      ...(url.startsWith("wss://") ? { tls: { rejectUnauthorized: false } } : {}),
    } as unknown as string[]);
    socket.binaryType = "arraybuffer";
    const inbox = new Inbox();
    socket.onmessage = (event) => inbox.push(event.data as string | ArrayBuffer);
    // Until a connection pumps its frames: the end of the socket is the last thing in its inbox.
    socket.onclose = () => inbox.push(null);
    return new Promise((resolve, reject) => {
      socket.onopen = () => resolve({ socket, inbox });
      socket.onerror = () => reject(new Error(`Could not open ${url}`));
    });
  }

  /** `/api/v1/rpc` as the owner; not initialized yet. */
  static async owner(host: Host): Promise<Connection> {
    const capability = Object.entries(host.literals).find(([, name]) => name === "capability")![0];
    const { socket, inbox } = await Connection.#socket(`ws://127.0.0.1:${host.port}/api/v1/rpc`, {
      "x-wonder-loopback-capability": capability,
    });
    const connection = new Connection(socket, (text) => socket.send(text));
    observing.current?.opened(connection, "rpc", "owner");
    connection.#pump(inbox, (frame) => (typeof frame === "string" ? frame : null));
    return connection;
  }

  /**
   * `/api/v1/rpc` as a paired phone outside the sealed channel: the session cookie and, unless
   * `origin` is null, the route's origin. Not initialized.
   */
  static async phone(
    host: Host,
    paired: Paired,
    options: { route?: Route; origin?: string | null; headers?: Record<string, string> } = {},
  ): Promise<Connection> {
    const route = options.route;
    const base = (route?.base ?? host.base).replace(/^http/, "ws");
    const origin = options.origin === undefined ? (route?.origin ?? PUBLIC_ORIGIN) : options.origin;
    const { socket, inbox } = await Connection.#socket(`${base}/api/v1/rpc`, {
      ...(route === undefined ? (origin === null ? {} : { origin }) : over(host, route, origin)),
      cookie: `__Host-wonder_session=${paired.sessionToken}`,
      ...options.headers,
    });
    const connection = new Connection(socket, (text) => socket.send(text));
    observing.current?.opened(connection, "rpc", "device");
    connection.#pump(inbox, (frame) => (typeof frame === "string" ? frame : null));
    return connection;
  }

  /** `auth.challenge` and `initialize` with the signed challenge, as a paired device signs in. */
  async signIn(paired: Paired, clientInfo: { name: string; version?: string } = { name: "cupola-oracle", version: "1" }): Promise<RpcAnswer> {
    const challenge = (await this.call("auth.challenge")).result as Challenge;
    return this.call("initialize", {
      protocolVersion: 1,
      clientInfo,
      auth: {
        deviceId: paired.deviceId,
        csrfToken: paired.csrfToken,
        ...(await signChallenge(challenge, paired.identity)),
      },
    });
  }

  /**
   * `/api/v1/rpc/sealed` as a paired device: handshake, session, then `auth.challenge` and
   * `initialize` unless `initialize` is false. `route` is the way in (loopback by default); the
   * handshake is bound to that route's origin. `tamper` flips one bit of the sealed session frame,
   * which the host answers by ending the socket.
   */
  static async sealed(
    host: Host,
    paired: Paired,
    options: {
      initialize?: boolean;
      route?: Route;
      origin?: string;
      headers?: Record<string, string>;
      tamper?: "session";
      /**
       * Renew the session instead of presenting one (crates/wonderd/src/rpc/sealed.rs, `Renewal`):
       * the first frame asks for a challenge, and this answers it. The host records none of
       * these frames; a refusal ends the socket before any connection is recorded.
       */
      renew?: (challenge: Challenge) => Promise<unknown> | unknown;
    } = {},
  ): Promise<Connection> {
    const route = options.route;
    const base = (route?.base ?? host.base).replace(/^http/, "ws");
    const { socket, inbox } = await Connection.#socket(`${base}/api/v1/rpc/sealed`, {
      ...(route === undefined ? {} : over(host, route)),
      origin: options.origin ?? route?.origin ?? EXTENSION_ORIGIN,
      ...options.headers,
    });
    const initiator = await SealedInitiator.create();
    socket.send(initiator.hello());
    const welcome = await inbox.next();
    if (typeof welcome !== "string") throw new Error("The host sent no welcome");
    const channel: SealedChannel = await initiator.finish(welcome, { pin: paired.pin, origin: route?.origin ?? host.base });
    const opening = channel.seal(
      JSON.stringify(options.renew === undefined ? { session: paired.sessionToken } : { renew: { deviceId: paired.deviceId } }),
    );
    if (options.tamper === "session") opening[opening.length - 1]! ^= 1;
    socket.send(opening);
    if (options.renew !== undefined) {
      const next = async (): Promise<any> => {
        const frame = await inbox.next().catch(() => null);
        return frame === null || typeof frame === "string" ? null : JSON.parse(channel.openText(new Uint8Array(frame)));
      };
      const offered = await next();
      const answered = offered?.challenge === undefined ? null : (socket.send(channel.seal(JSON.stringify(await options.renew(offered.challenge)))), await next());
      if (answered?.renewed === undefined) {
        // Refused: one sealed error with no id, then the host ends the socket.
        while ((await inbox.next()) !== null) continue;
        throw new RenewalRefused(String(offered?.error?.message ?? answered?.error?.message ?? "the host ended the socket"));
      }
      Connection.renewed = answered.renewed as Paired;
    }
    const connection = new Connection(socket, (text) => socket.send(channel.seal(text)));
    connection.#sealRaw = (bytes) => socket.send(bytes);
    connection.#seal = (text) => channel.seal(text);
    observing.current?.opened(connection, "rpc-sealed", "device");
    connection.#pump(inbox, (frame) =>
      frame === null || typeof frame === "string" ? null : channel.openText(new Uint8Array(frame)),
    );
    if (options.initialize !== false) {
      const initialized = await connection.signIn(paired);
      if (initialized.error !== undefined) throw new Error(`initialize: ${initialized.error.message}`);
    }
    return connection;
  }

  /** The session the last renewal returned (`sessionToken`, `csrfToken`, `deviceId`, `hostInstallationId`). */
  static renewed: Pick<Paired, "sessionToken" | "csrfToken" | "deviceId" | "hostInstallationId"> | undefined;

  #sealRaw: ((bytes: ReturnType<SealedChannel["seal"]>) => void) | undefined;
  #seal: ((text: string) => ReturnType<SealedChannel["seal"]>) | undefined;

  /**
   * Sends a sealed frame with one bit flipped, as a relay that altered it would deliver it, and
   * waits for the host to end the socket. The host records nothing of a frame it cannot open.
   */
  async tampered(): Promise<void> {
    if (this.#seal === undefined || this.#sealRaw === undefined) throw new Error("Not a sealed connection");
    await observing.current?.beforeCall();
    const frame = this.#seal(JSON.stringify({ jsonrpc: "2.0", id: this.#nextId++, method: "host.name" }));
    frame[frame.length - 1]! ^= 1;
    this.#sealRaw(frame);
    await eventually("the host to end the socket", () => this.closed);
  }

  #pump(inbox: Inbox, open: (frame: Frame) => string | null) {
    this.socket.onclose = () => {
      this.closed = true;
      observing.current?.closed(this, this.#closing);
      inbox.push(null);
      for (const resolve of this.#waiting.values()) resolve({ error: { code: 0, message: "closed" } });
      this.#waiting.clear();
    };
    void (async () => {
      for (;;) {
        let frame: Frame;
        try {
          frame = await inbox.next(3600);
        } catch {
          return;
        }
        if (frame === null) return;
        const text = open(frame);
        if (text !== null) this.#receive(text);
      }
    })();
  }

  call(
    method: string,
    params?: unknown,
    options: { barrier?: boolean; id?: string } = {},
  ): Promise<RpcAnswer> {
    const observer = options.barrier === true ? undefined : observing.current;
    if (observer === undefined) return this.#call(method, params, options);
    return observer.beforeCall().then(() => this.#call(method, params, options));
  }

  #call(method: string, params: unknown, options: { barrier?: boolean; id?: string }): Promise<RpcAnswer> {
    // A barrier call only waits for the host; the normalizer drops it by its id (FORMAT.md). It
    // has its own counter, so recorded calls are numbered the same however long a wait took.
    const id =
      options.id ?? (options.barrier === true ? `${BARRIER_ID}${this.#nextBarrier++}` : this.#nextId++);
    // A socket the host has already ended answers nothing: the same answer as when it ends mid-call.
    if (this.closed) return Promise.resolve({ error: { code: 0, message: "closed" } });
    return new Promise((resolve) => {
      this.#waiting.set(id, (answer) => {
        if (answer.result !== undefined && method === "events.subscribe") {
          this.subscriptions += 1;
          const cursor = (answer.result as { cursor?: { sequence?: number } }).cursor;
          this.deliveredSequence = Math.max(this.deliveredSequence, Number(cursor?.sequence ?? 0));
        }
        if (answer.result !== undefined && method === "events.unsubscribe") this.subscriptions -= 1;
        resolve(answer);
      });
      this.#send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
    });
  }

  /**
   * A frame exactly as given: for what a well-behaved client never sends. Returns once the host
   * has answered it (or ignored it), so the next frame is recorded after its answer.
   */
  async raw(text: string): Promise<void> {
    await observing.current?.beforeCall();
    this.#send(text);
    await this.call("host.name", undefined, { barrier: true });
    await this.call("host.name", undefined, { barrier: true });
  }

  /** One of the device's HTTP API calls through the bridge, with its body decoded. */
  async http(method: string, path: string, body?: unknown, options: { barrier?: boolean } = {}): Promise<HostAnswer> {
    const answer = await this.call(
      "http.request",
      { method, path, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      options,
    );
    if (answer.error !== undefined) {
      return { status: 0, json: answer.error, text: answer.error.message, headers: new Headers() };
    }
    const result = answer.result as { status: number; body: string };
    const text = Buffer.from(result.body, "base64").toString("utf8");
    let json: unknown = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: result.status, json, text, headers: new Headers() };
  }

  /** Waits for a notification this connection has not handed out yet. */
  async notification(what: string, match: (notification: Notification) => boolean, seconds = 20): Promise<Notification> {
    return eventually(what, () => this.notifications.find(match), seconds);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.#closing = true;
    this.socket.close();
    await eventually("the socket to close", () => this.closed);
  }
}

/**
 * Opens one of the host's other WebSockets as the owner, sends `first` and closes. The recorder
 * keeps the upgrade only: frames on these sockets are not recorded (FORMAT.md, "Not recorded").
 */
export async function ownerSocket(host: Host, path: string, first: unknown): Promise<void> {
  const capability = Object.entries(host.literals).find(([, name]) => name === "capability")![0];
  const socket = new WebSocket(`ws://127.0.0.1:${host.port}${path}`, {
    headers: { "x-wonder-loopback-capability": capability },
  } as unknown as string[]);
  let closed = false;
  socket.onclose = () => (closed = true);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error(`Could not open ${path}`));
  });
  socket.send(JSON.stringify(first));
  socket.close();
  await eventually("the socket to close", () => closed);
}

/**
 * A WebSocket to `path` that upgrades and then says nothing: a sealed handshake that never starts
 * holds its place until the socket ends. `open` is false when the host refused the upgrade.
 */
export async function silentSocket(
  host: Host,
  path: string,
  headers: Record<string, string>,
): Promise<{ readonly open: boolean; close(): Promise<void> }> {
  await observing.current?.beforeCall();
  const socket = new WebSocket(`ws://127.0.0.1:${host.port}${path}`, { headers } as unknown as string[]);
  let closed = false;
  const open = await new Promise<boolean>((resolve) => {
    socket.onopen = () => resolve(true);
    socket.onerror = () => resolve(false);
    socket.onclose = () => {
      closed = true;
      resolve(false);
    };
  });
  return {
    open,
    close: async () => {
      if (!open || closed) return;
      socket.close();
      await eventually("the socket to close", () => closed);
    },
  };
}

/**
 * Upgrades a raw TCP connection to `path` and sends only the header of a binary frame that
 * promises `length` bytes, which no WebSocket client would: returns once the host has ended the
 * connection (it must not wait for the bytes). `authority` says the host opens an RPC connection
 * on this upgrade (the owner's `/api/v1/rpc`); a sealed one has not finished its handshake.
 */
export async function oversizedFrame(
  host: Host,
  path: string,
  headers: Record<string, string>,
  length: number,
  authority?: "owner" | "device",
): Promise<void> {
  const observer = observing.current;
  await observer?.beforeCall();
  const started = observer?.httpStarted?.() ?? 0;
  const requestHeaders: Record<string, string> = { host: `127.0.0.1:${host.port}`, upgrade: "websocket", ...headers };
  const head =
    [
      `GET ${path} HTTP/1.1`,
      ...Object.entries(requestHeaders).map(([name, value]) => `${name}: ${value}`),
      "connection: Upgrade",
      `sec-websocket-key: ${Crypto.randomBytes(16).toString("base64")}`,
      "sec-websocket-version: 13",
    ].join("\r\n") + "\r\n\r\n";
  const connection = {};
  await new Promise<void>((resolve, reject) => {
    const socket = Net.connect({ host: "127.0.0.1", port: host.port }, () => socket.write(head));
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`${path}: the host waited for a ${length}-byte frame it can never accept`));
    }, 20_000);
    socket.on("data", (chunk: Buffer) => {
      if (upgraded) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [statusLine = "", ...lines] = buffer.subarray(0, end).toString("latin1").split("\r\n");
      const status = Number(statusLine.split(" ")[1]);
      const responseHeaders: Record<string, string> = {};
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon > 0) responseHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      observer?.http?.({
        started,
        method: "GET",
        path,
        requestHeaders,
        requestBody: new Uint8Array(),
        status,
        responseHeaders,
        responseBody: status === 101 ? undefined : new Uint8Array(buffer.subarray(end + 4)),
      });
      if (status !== 101) {
        clearTimeout(timer);
        socket.destroy();
        return reject(new Error(`${path}: upgrade refused with ${status}`));
      }
      upgraded = true;
      if (authority !== undefined) observer?.opened(connection, "rpc", authority);
      // A masked binary frame header (FIN, opcode 2, 64-bit length) and nothing after it.
      const frame = Buffer.alloc(14);
      frame[0] = 0x82;
      frame[1] = 0x80 | 127;
      frame.writeBigUInt64BE(BigInt(length), 2);
      socket.write(frame);
    });
    const ended = () => {
      clearTimeout(timer);
      if (upgraded && authority !== undefined) observer?.closed(connection, false);
      if (upgraded) resolve();
      else reject(new Error(`${path}: the connection ended before the upgrade`));
    };
    socket.on("end", () => socket.destroy());
    socket.on("close", ended);
    socket.on("error", () => undefined);
  });
}
