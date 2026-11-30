/**
 * The worker's own calls to T3 on the paired computer, over a `t3.socket` (t3Socket.ts) in T3's
 * Effect RPC JSON protocol: what Cupola's pages and the tab's first side channels need (the
 * computer's descriptor and session, recent chats, the new tab's agents and Projects, starting a
 * chat). Tabs talk to T3 through their own sockets (tunnel.ts); these calls never cross a tab.
 */
import { openT3Socket, type SealedHost, type T3Socket } from "./t3Socket.ts";

/** How long one call may take before it is given up (T3's own calls answer in milliseconds). */
const CALL_MS = 20_000;

/** T3 answered the call with a failure; `message` is T3's, or the host's refusal sentence. */
export class T3CallFailed extends Error {
  override name = "T3CallFailed";
}

interface Waiting {
  readonly onChunk?: (values: ReadonlyArray<unknown>) => boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface Frame {
  readonly _tag?: string;
  readonly requestId?: string;
  readonly values?: ReadonlyArray<unknown>;
  readonly exit?: { readonly _tag?: string; readonly value?: unknown; readonly cause?: unknown };
}

function failureMessage(cause: unknown): string {
  const text = JSON.stringify(cause ?? null);
  const found = /"message":"((?:[^"\\]|\\.)*)"/.exec(text);
  return found ? JSON.parse(`"${found[1]}"`) : `T3 answered with a failure: ${text.slice(0, 200)}`;
}

/** One T3 socket for a batch of calls. Close it when done. */
export class T3Client {
  readonly #waiting = new Map<string, Waiting>();
  #nextId = 1;
  #socket: T3Socket | undefined;
  #closed = false;

  private constructor() {}

  static async open(host: SealedHost): Promise<T3Client> {
    const client = new T3Client();
    client.#socket = await openT3Socket(host, {
      onFrame: (text) => client.#heard(text),
      onClosed: (code, reason) => client.#end(new Error(`The connection to T3 closed (${code} ${reason}).`)),
    });
    return client;
  }

  /** A unary call: its success value. */
  request<T = unknown>(tag: string, payload: unknown): Promise<T> {
    return this.#start(tag, payload) as Promise<T>;
  }

  /** A stream's items until `take` returns `true` for one; then the stream is interrupted. */
  async streamUntil<T = unknown>(tag: string, payload: unknown, take: (item: T) => boolean): Promise<T> {
    let found: T | undefined;
    await this.#start(tag, payload, (values) => {
      for (const value of values) {
        if (take(value as T)) {
          found = value as T;
          return true;
        }
      }
      return false;
    });
    if (found === undefined) throw new T3CallFailed(`${tag} ended before it sent what was asked.`);
    return found;
  }

  /**
   * A stream that stays open: `onItem` hears each item until it returns `true` (the stream is then
   * interrupted). Only the first item has to arrive in time. Resolves when the stream ends; rejects
   * when T3 fails it or the socket closes.
   */
  watch<T = unknown>(tag: string, payload: unknown, onItem: (item: T) => boolean): Promise<void> {
    return this.#start(tag, payload, (values) => values.some((value) => onItem(value as T)), true).then(() => {});
  }

  /** True once the socket closed or `close` was called: open another client then. */
  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    this.#end(new Error("Closed."));
  }

  #start(
    tag: string,
    payload: unknown,
    onChunk?: (values: ReadonlyArray<unknown>) => boolean,
    openEnded = false,
  ): Promise<unknown> {
    const socket = this.#socket;
    if (socket === undefined || this.#closed) return Promise.reject(new Error("The connection to T3 closed."));
    const id = String(this.#nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new T3CallFailed(`${tag} did not answer in time.`));
      }, CALL_MS);
      this.#waiting.set(id, {
        ...(onChunk
          ? {
              onChunk: (values: ReadonlyArray<unknown>) => {
                // An open-ended stream answered: it may now stay quiet for as long as nothing changes.
                if (openEnded) clearTimeout(timer);
                return onChunk(values);
              },
            }
          : {}),
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] })).catch((error: unknown) => {
        this.#waiting.get(id)?.reject(new T3CallFailed(error instanceof Error ? error.message : String(error)));
        this.#waiting.delete(id);
      });
    });
  }

  #heard(text: string) {
    let frame: Frame;
    try {
      frame = JSON.parse(text) as Frame;
    } catch {
      return;
    }
    if (frame._tag === "Ping") {
      void this.#socket?.send(JSON.stringify({ _tag: "Pong" })).catch(() => {});
      return;
    }
    const id = frame.requestId;
    if (id === undefined) return;
    const waiting = this.#waiting.get(id);
    if (waiting === undefined) return;
    if (frame._tag === "Chunk") {
      void this.#socket?.send(JSON.stringify({ _tag: "Ack", requestId: id })).catch(() => {});
      if (waiting.onChunk?.(frame.values ?? []) === true) {
        this.#waiting.delete(id);
        void this.#socket?.send(JSON.stringify({ _tag: "Interrupt", requestId: id })).catch(() => {});
        waiting.resolve(undefined);
      }
      return;
    }
    if (frame._tag === "Exit") {
      this.#waiting.delete(id);
      if (frame.exit?._tag === "Success") waiting.resolve(frame.exit.value);
      else waiting.reject(new T3CallFailed(failureMessage(frame.exit?.cause)));
    }
  }

  #end(error: Error) {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket?.close();
    for (const waiting of this.#waiting.values()) waiting.reject(error);
    this.#waiting.clear();
  }
}

/** Runs `use` with a client on its own socket, closed afterwards. */
export async function withT3<T>(host: SealedHost, use: (client: T3Client) => Promise<T>): Promise<T> {
  const client = await T3Client.open(host);
  try {
    return await use(client);
  } finally {
    client.close();
  }
}
