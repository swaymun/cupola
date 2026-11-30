// A WebSocket client small enough to read, used in place of the runtime's own while a replay runs:
// it shows the answer to the upgrade request (status and headers), which the standard WebSocket
// hides and the oracle records. Only what the oracle driver uses: text and binary frames, close.
import * as Crypto from "node:crypto";
import * as Net from "node:net";
import * as Tls from "node:tls";

import type { HttpExchange } from "./observations.ts";

export interface UpgradeWatcher {
  httpStarted(): number;
  http(exchange: HttpExchange): void;
}

const watcher: { current: UpgradeWatcher | undefined } = { current: undefined };
export const watchUpgrades = (next: UpgradeWatcher | undefined): void => {
  watcher.current = next;
};

type Listener<E> = ((event: E) => void) | null;

/** Parses an HTTP/1.1 response head into status and headers (repeated names keep every value). */
export function parseHead(head: string): { status: number; headers: Record<string, string | string[]> } {
  const [statusLine = "", ...lines] = head.split("\r\n");
  const status = Number(statusLine.split(" ")[1]);
  const headers: Record<string, string | string[]> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const seen = headers[name];
    headers[name] = seen === undefined ? value : Array.isArray(seen) ? [...seen, value] : [seen, value];
  }
  return { status, headers };
}

/** One client-to-host frame: masked, as RFC 6455 requires of a client. */
export function encodeFrame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const frame = Buffer.alloc(header + 4 + length);
  frame[0] = 0x80 | opcode;
  if (length < 126) frame[1] = 0x80 | length;
  else if (length < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  const mask = Crypto.randomBytes(4);
  mask.copy(frame, header);
  for (let index = 0; index < length; index += 1) frame[header + 4 + index] = payload[index]! ^ mask[index % 4]!;
  return frame;
}

/** Takes whole host-to-client frames off the front of `buffer`. */
export function decodeFrames(buffer: Buffer): { frames: Array<{ fin: boolean; opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ fin: boolean; opcode: number; payload: Buffer }> = [];
  let at = 0;
  for (;;) {
    if (buffer.length - at < 2) break;
    const first = buffer[at]!;
    const second = buffer[at + 1]!;
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (buffer.length - at < 4) break;
      length = buffer.readUInt16BE(at + 2);
      header = 4;
    } else if (length === 127) {
      if (buffer.length - at < 10) break;
      length = Number(buffer.readBigUInt64BE(at + 2));
      header = 10;
    }
    const masked = (second & 0x80) !== 0;
    const start = at + header + (masked ? 4 : 0);
    if (buffer.length < start + length) break;
    const payload = Buffer.from(buffer.subarray(start, start + length));
    if (masked) {
      const mask = buffer.subarray(at + header, at + header + 4);
      for (let index = 0; index < length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
    }
    frames.push({ fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload });
    at = start + length;
  }
  return { frames, rest: buffer.subarray(at) };
}

export class ObservedWebSocket {
  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  onopen: Listener<unknown> = null;
  onmessage: Listener<{ data: string | ArrayBuffer }> = null;
  onerror: Listener<unknown> = null;
  onclose: Listener<unknown> = null;
  readonly #socket: Net.Socket;
  #buffer: Buffer = Buffer.alloc(0);
  #upgraded = false;
  #ended = false;
  #closeSent = false;
  #parts: Buffer[] = [];
  #partsOpcode = 0;

  constructor(url: string | URL, options?: unknown) {
    const target = new URL(String(url));
    const given =
      options !== null && typeof options === "object" && "headers" in options
        ? (options.headers as Record<string, string>)
        : {};
    const path = `${target.pathname}${target.search}`;
    const requestHeaders: Record<string, string> = { host: target.host, upgrade: "websocket", ...given };
    const started = watcher.current?.httpStarted() ?? 0;
    const head =
      [
        `GET ${path} HTTP/1.1`,
        ...Object.entries(requestHeaders).map(([name, value]) => `${name}: ${value}`),
        "connection: Upgrade",
        `sec-websocket-key: ${Crypto.randomBytes(16).toString("base64")}`,
        "sec-websocket-version: 13",
      ].join("\r\n") + "\r\n\r\n";
    // `wss:` is the home network listener, whose certificate is self-signed by the host key: the
    // sealed handshake inside pins that key, and the driver checks the listener's pin (`pinOf`).
    this.#socket =
      target.protocol === "wss:"
        ? Tls.connect({ host: target.hostname, port: Number(target.port), rejectUnauthorized: false }, () => this.#socket.write(head))
        : Net.connect({ host: target.hostname, port: Number(target.port) }, () => this.#socket.write(head));
    this.#socket.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      if (!this.#upgraded) {
        const end = this.#buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const answer = parseHead(this.#buffer.subarray(0, end).toString("latin1"));
        this.#buffer = this.#buffer.subarray(end + 4);
        if (answer.status !== 101) {
          // A refusal carries a body; it is recorded once the host ends the answer.
          this.#refused = { started, path, requestHeaders, ...answer };
          this.#socket.end();
          return;
        }
        this.#upgraded = true;
        watcher.current?.http({
          started,
          method: "GET",
          path,
          requestHeaders,
          requestBody: new Uint8Array(),
          status: answer.status,
          responseHeaders: answer.headers,
          responseBody: undefined,
        });
        this.onopen?.({});
      }
      this.#drain();
    });
    this.#socket.on("error", () => this.#finish(true));
    // The host has sent everything once its side ends. Waiting for `close` is not enough: after a
    // host ends a socket it refuses (a sealed frame it cannot open), bun's net socket reports
    // `end` and then never `close`, and the driver would wait for that socket for ever.
    this.#socket.on("end", () => {
      this.#finish(false);
      this.#socket.destroy();
    });
    this.#socket.on("close", () => this.#finish(false));
  }

  #refused:
    | { started: number; path: string; requestHeaders: Record<string, string>; status: number; headers: Record<string, string | string[]> }
    | undefined;

  #drain(): void {
    const { frames, rest } = decodeFrames(this.#buffer);
    this.#buffer = rest;
    for (const frame of frames) {
      if (frame.opcode === 0x9) {
        this.#socket.write(encodeFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x8) {
        if (!this.#closeSent) {
          this.#closeSent = true;
          this.#socket.write(encodeFrame(0x8, frame.payload.subarray(0, 2)));
        }
        this.#socket.end();
        continue;
      }
      if (frame.opcode !== 0) this.#partsOpcode = frame.opcode;
      this.#parts.push(frame.payload);
      if (!frame.fin) continue;
      const whole = Buffer.concat(this.#parts);
      this.#parts = [];
      const data =
        this.#partsOpcode === 0x1
          ? whole.toString("utf8")
          : (whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.length) as ArrayBuffer);
      this.onmessage?.({ data });
    }
  }

  #finish(failed: boolean): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.#refused !== undefined) {
      const { started, path, requestHeaders, status, headers } = this.#refused;
      watcher.current?.http({
        started,
        method: "GET",
        path,
        requestHeaders,
        requestBody: new Uint8Array(),
        status,
        responseHeaders: headers,
        responseBody: new Uint8Array(this.#buffer),
      });
    }
    if (!this.#upgraded) {
      this.onerror?.({ failed });
      return;
    }
    // A standard WebSocket reports the close as a task of its own, after the messages before it
    // and whatever their handlers awaited. Bun reports a socket's end in the same turn as its last
    // data, so a reader that awaits each message would see the close before the last answer.
    setImmediate(() => this.onclose?.({}));
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.#ended || this.#closeSent) return;
    if (typeof data === "string") this.#socket.write(encodeFrame(0x1, Buffer.from(data, "utf8")));
    else this.#socket.write(encodeFrame(0x2, data instanceof Uint8Array ? data : new Uint8Array(data)));
  }

  close(): void {
    if (this.#ended || this.#closeSent) return;
    this.#closeSent = true;
    this.#socket.write(encodeFrame(0x8, new Uint8Array()));
  }
}
