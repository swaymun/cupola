import type * as Socket from "effect/socket/Socket";

import { isLinkUrl, RPC_PORT_NAME, type RpcPortToTab, type RpcPortToWorker } from "./protocol.ts";

type SocketEventType = "open" | "message" | "error" | "close";
type Listener = (event: Socket.WebSocketEvent) => void;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/**
 * A WebSocket-shaped object whose other end is the service worker. Upstream's RPC session opens
 * one of these where it would open a WebSocket to a T3 server; frames are unchanged.
 *
 * Connecting wakes a stopped worker. If the worker stops later the port disconnects, the socket
 * closes, and upstream's connection supervisor opens a new session, which connects a new port.
 */
class PortSocket implements Socket.WebSocketLike {
  readyState = CONNECTING;
  readonly #listeners = new Map<SocketEventType, Set<{ listener: Listener; once: boolean }>>();
  readonly #port: chrome.runtime.Port;

  constructor(url: string) {
    this.#port = chrome.runtime.connect({ name: RPC_PORT_NAME });
    this.#port.onMessage.addListener((message: RpcPortToTab) => {
      switch (message.t) {
        case "open":
          this.readyState = OPEN;
          this.#dispatch("open", {});
          return;
        case "frame":
          this.#dispatch("message", { data: message.data });
          return;
        case "close":
          this.#closed(message.code, message.reason);
          return;
      }
    });
    this.#port.onDisconnect.addListener(() => {
      // Reading lastError marks it handled; a worker that went away is an ordinary close here.
      const reason = chrome.runtime.lastError?.message ?? "The Cupola link went away.";
      this.#closed(1006, reason);
    });
    this.#post({ t: "open", url });
  }

  addEventListener(type: SocketEventType, listener: Listener, options?: { readonly once?: boolean }) {
    let listeners = this.#listeners.get(type);
    if (listeners === undefined) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add({ listener, once: options?.once === true });
  }

  removeEventListener(type: SocketEventType, listener: Listener) {
    const listeners = this.#listeners.get(type);
    if (listeners === undefined) return;
    for (const entry of listeners) {
      if (entry.listener === listener) listeners.delete(entry);
    }
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    if (typeof data !== "string") {
      throw new TypeError("The Cupola link carries text frames only.");
    }
    if (this.readyState !== OPEN) {
      throw new DOMException("The Cupola link is not open.", "InvalidStateError");
    }
    this.#post({ t: "frame", data });
  }

  close(code = 1000, reason = "") {
    if (this.readyState === CLOSED) return;
    this.#post({ t: "close", code, reason });
    this.#port.disconnect();
    this.#closed(code, reason);
  }

  #post(message: RpcPortToWorker) {
    try {
      this.#port.postMessage(message);
    } catch {
      // The port is already gone; onDisconnect reports the close.
    }
  }

  #closed(code: number, reason: string) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.#dispatch("close", { code, reason, wasClean: code === 1000 });
  }

  #dispatch(type: SocketEventType, event: object) {
    const listeners = this.#listeners.get(type);
    if (listeners === undefined) return;
    for (const entry of [...listeners]) {
      if (entry.once) listeners.delete(entry);
      entry.listener(event as Socket.WebSocketEvent);
    }
  }
}

/**
 * Replaces `Socket.layerWebSocketConstructorGlobal`'s constructor. Only link addresses open; a
 * session for any other address is refused, so no tab talks to a server on its own.
 */
export function cupolaWebSocketConstructor(url: string): Socket.WebSocketLike {
  if (!isLinkUrl(url)) {
    throw new TypeError(`Cupola tabs connect through the link only, not to ${new URL(url).host}.`);
  }
  return new PortSocket(url);
}
