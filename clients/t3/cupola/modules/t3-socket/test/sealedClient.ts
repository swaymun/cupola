// @effect-diagnostics globalDate:off globalTimers:off -- a plain socket client with wall-clock deadlines.
/**
 * A paired device's side of the sealed RPC socket (`/api/v1/rpc/sealed`), as far as these tests
 * need it: the handshake, calls, and the notifications in the order they arrived. It is the wire a
 * phone or the extension speaks; nothing here is shared with the host's code but the sealed channel.
 */
import { Initiator, type Opener, type Sealer } from "@cupola/module-sealed/channel";
import { assert } from "@effect/vitest";
import * as Result from "effect/Result";
import { WebSocket } from "ws";

export interface RpcFailure {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}
export type Outcome = { readonly result: unknown } | { readonly error: RpcFailure } | { readonly closed: true };

export interface Notification {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface SealedClient {
  readonly call: (method: string, params?: unknown) => Promise<Outcome>;
  /** `call`, expecting a result. */
  readonly ok: (method: string, params?: unknown) => Promise<unknown>;
  /** Every notification so far, in order. */
  readonly notifications: Array<Notification>;
  /** Resolves with the first notification at or after `from` that `match` accepts. */
  readonly waitFor: (match: (notification: Notification) => boolean, from?: number, timeoutMs?: number) => Promise<Notification>;
  /** The largest sealed frame the host sent, in bytes. */
  readonly largestFrame: () => number;
  /** Errors the host sent that answer no call (`id: null`), such as `BUSY` for a dropped notification. */
  readonly unsolicited: Array<RpcFailure>;
  /** Stops and resumes reading the socket, as a device that is suspended or slow. */
  readonly pause: () => void;
  readonly resume: () => void;
  readonly close: () => Promise<void>;
  readonly closed: Promise<void>;
}

const utf8 = new TextEncoder();

/** Opens the sealed socket at `url` for `origin`, checks the host's pin and sends the session. */
export async function connectSealed(
  url: string,
  origin: string,
  pin: string,
  session: string,
  /** Every RPC frame after the handshake: `c` sent by the device, `h` sent by the host. */
  onFrame: (direction: "c" | "h", text: string) => void = () => undefined,
): Promise<SealedClient> {
  const authority = origin.startsWith("https://") ? origin.slice("https://".length) : undefined;
  const socket = new WebSocket(url, {
    headers: { origin, ...(authority === undefined ? {} : { host: authority }) },
    perMessageDeflate: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("unexpected-response", (_request, response) => reject(new Error(`the upgrade was refused with ${response.statusCode}`)));
    socket.once("error", reject);
  });
  const initiator = Initiator.make();
  if (Result.isFailure(initiator)) return assert.fail("no ephemeral key");
  const welcome = new Promise<string | undefined>((resolve) => {
    socket.once("message", (data: Buffer, isBinary: boolean) => resolve(isBinary ? undefined : data.toString("utf8")));
    socket.once("close", () => resolve(undefined));
  });
  socket.send(initiator.success.hello());
  const answer = await welcome;
  const channel = answer === undefined ? undefined : initiator.success.finish(answer, pin, origin);
  if (channel === undefined || Result.isFailure(channel)) {
    socket.terminate();
    return assert.fail("the sealed handshake failed");
  }
  const sealer: Sealer = channel.success.sealer;
  const opener: Opener = channel.success.opener;

  const pending = new Map<number, (outcome: Outcome) => void>();
  const notifications: Array<Notification> = [];
  const unsolicited: Array<RpcFailure> = [];
  const watchers = new Set<() => void>();
  let nextId = 1;
  let largest = 0;
  let ended = false;
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      ended = true;
      for (const resolvePending of pending.values()) resolvePending({ closed: true });
      pending.clear();
      for (const watcher of watchers) watcher();
      resolve();
    });
  });
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    const opened = isBinary ? opener.open(new Uint8Array(data)) : undefined;
    if (opened === undefined || Result.isFailure(opened)) {
      socket.terminate();
      return;
    }
    largest = Math.max(largest, data.length);
    const received = Buffer.from(opened.success).toString("utf8");
    onFrame("h", received);
    const frame = JSON.parse(received) as {
      readonly id?: number | null;
      readonly method?: string;
      readonly params?: Record<string, unknown>;
      readonly result?: unknown;
      readonly error?: RpcFailure;
    };
    if (typeof frame.method === "string") {
      notifications.push({ method: frame.method, params: frame.params ?? {} });
      for (const watcher of watchers) watcher();
      return;
    }
    if (frame.id === null && frame.error !== undefined) unsolicited.push(frame.error);
    const resolvePending = typeof frame.id === "number" ? pending.get(frame.id) : undefined;
    if (typeof frame.id !== "number" || resolvePending === undefined) return;
    pending.delete(frame.id);
    resolvePending(frame.error === undefined ? { result: frame.result ?? null } : { error: frame.error });
  });

  const seal = (text: string): Uint8Array => {
    const sealed = sealer.seal(utf8.encode(text));
    return Result.isSuccess(sealed) ? sealed.success : assert.fail("the frame did not seal");
  };
  socket.send(seal(JSON.stringify({ session })));

  const call: SealedClient["call"] = (method, params) =>
    new Promise((resolve) => {
      if (ended || socket.readyState !== WebSocket.OPEN) {
        resolve({ closed: true });
        return;
      }
      const id = nextId;
      nextId += 1;
      pending.set(id, resolve);
      const sent = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      onFrame("c", sent);
      socket.send(seal(sent));
    });

  return {
    call,
    ok: async (method, params) => {
      const outcome = await call(method, params);
      return "result" in outcome ? outcome.result : assert.fail(`${method} answered ${JSON.stringify(outcome)}`);
    },
    notifications,
    waitFor: (match, from = 0, timeoutMs = 30_000) =>
      new Promise((resolve, reject) => {
        let at = from;
        const timer = setTimeout(() => {
          watchers.delete(look);
          reject(new Error(`no matching notification in ${timeoutMs} ms; ${notifications.length} arrived`));
        }, timeoutMs);
        const look = (): void => {
          for (; at < notifications.length; at += 1) {
            if (!match(notifications[at]!)) continue;
            clearTimeout(timer);
            watchers.delete(look);
            resolve(notifications[at]!);
            return;
          }
          if (ended) {
            clearTimeout(timer);
            watchers.delete(look);
            reject(new Error("the connection ended before a matching notification"));
          }
        };
        watchers.add(look);
        look();
      }),
    largestFrame: () => largest,
    unsolicited,
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    close: async () => {
      socket.close();
      await closed;
    },
    closed,
  };
}

/**
 * A T3 connection through `t3.socket`: sends T3 frames (in parts when long) and joins `t3.frame`
 * parts back into T3's frames, acknowledging stream chunks as T3's clients do.
 */
export interface T3Socket {
  readonly id: string;
  /** T3's frames received on this socket, parsed, in order. */
  readonly frames: Array<Record<string, unknown>>;
  readonly sendFrame: (frame: unknown) => Promise<Outcome>;
  /** Sends a Request and resolves with its `Exit` frame. */
  readonly request: (tag: string, payload: unknown, headers?: ReadonlyArray<readonly [string, string]>) => Promise<Record<string, unknown>>;
  /** Starts a streaming Request; `values` grows as chunks arrive (each is acknowledged). */
  readonly stream: (tag: string, payload: unknown) => Promise<{ readonly requestId: string; readonly values: Array<unknown> }>;
  /** Resolves once `probe` returns a value, looking again whenever a frame arrives. */
  readonly until: <T>(probe: () => T | undefined, what: string, timeoutMs?: number) => Promise<T>;
  /** The `t3.closed` notification of this socket, if it arrived. */
  readonly closedWith: () => Notification | undefined;
}

export async function openT3(client: SealedClient, partBytes = 128 * 1024): Promise<T3Socket> {
  const opened = (await client.ok("t3.open", {})) as { readonly id: string };
  const id = opened.id;
  const frames: Array<Record<string, unknown>> = [];
  const streams = new Map<string, Array<unknown>>();
  let read = 0;
  let partial = "";
  let nextRequest = 1;

  const sendFrame = async (frame: unknown): Promise<Outcome> => {
    const text = typeof frame === "string" ? frame : JSON.stringify(frame);
    let last: Outcome = { result: {} };
    for (let at = 0; at === 0 || at < text.length; at += partBytes) {
      const more = at + partBytes < text.length;
      last = await client.call("t3.send", { id, frame: text.slice(at, at + partBytes), ...(more ? { more } : {}) });
      if (!("result" in last)) return last;
    }
    return last;
  };

  /** Joins the parts that arrived since the last look and acknowledges new stream chunks. */
  const drain = async (): Promise<void> => {
    while (read < client.notifications.length) {
      const notification = client.notifications[read]!;
      // Counted as read before the acknowledgement below is awaited: two waits on one socket (two
      // streams opened together) drain at once, and neither may take a part the other already joined.
      read += 1;
      if (notification.method !== "t3.frame" || notification.params["id"] !== id) continue;
      partial += String(notification.params["frame"]);
      if (notification.params["more"] === true) continue;
      const frame = JSON.parse(partial) as Record<string, unknown>;
      partial = "";
      frames.push(frame);
      if (frame["_tag"] === "Chunk") {
        const requestId = String(frame["requestId"]);
        streams.get(requestId)?.push(...(frame["values"] as ReadonlyArray<unknown>));
        // Effect RPC's flow control: T3 sends the next chunk of a stream once this one is acknowledged.
        await sendFrame({ _tag: "Ack", requestId });
      }
    }
  };

  const until: T3Socket["until"] = async (probe, what, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await drain();
      const found = probe();
      if (found !== undefined) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return assert.fail(`${what}: not within ${timeoutMs} ms; last frames: ${JSON.stringify(frames.slice(-3)).slice(0, 1500)}`);
      }
      const from = client.notifications.length;
      // Either a frame arrived or the time ran out; the loop's own deadline reports the latter.
      await client.waitFor(() => true, from, remaining).then(
        () => true,
        () => false,
      );
    }
  };

  const start = async (tag: string, payload: unknown, headers: ReadonlyArray<readonly [string, string]> = []) => {
    const requestId = String(nextRequest);
    nextRequest += 1;
    const sent = await sendFrame({ _tag: "Request", id: requestId, tag, payload, headers });
    if (!("result" in sent)) assert.fail(`t3.send of ${tag} answered ${JSON.stringify(sent)}`);
    return requestId;
  };

  return {
    id,
    frames,
    sendFrame,
    until,
    request: async (tag, payload, headers) => {
      const requestId = await start(tag, payload, headers);
      return until(
        () => frames.find((frame) => frame["_tag"] === "Exit" && frame["requestId"] === requestId),
        `the Exit of ${tag}`,
      );
    },
    stream: async (tag, payload) => {
      const values: Array<unknown> = [];
      const requestId = String(nextRequest);
      streams.set(requestId, values);
      assert.strictEqual(await start(tag, payload), requestId);
      return { requestId, values };
    },
    closedWith: () => client.notifications.find((entry) => entry.method === "t3.closed" && entry.params["id"] === id),
  };
}
