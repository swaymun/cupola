// @effect-diagnostics nodeBuiltinImport:off -- raw HTTP/1.1 over a loopback socket, byte for byte.
/**
 * Raw requests and the shape of their answers, as test/axum.answers.json was recorded from the
 * Rust host and as test/axum.test.ts asks the port.
 */
import * as NodeNet from "node:net";

export interface WireCase {
  readonly method: string;
  readonly path: string;
  /** Sent as given; `host` defaults to the listener's own address. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
  readonly body?: string;
}

export interface WireShape {
  readonly status: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: string;
}

/** The headers that are part of the contract; the rest (date, lengths, framing) differ by server. */
const KEPT = new Set([
  "content-type",
  "allow",
  "cache-control",
  "retry-after",
  "x-frame-options",
  "referrer-policy",
  "x-content-type-options",
  "content-security-policy",
  "upgrade",
]);

export function requestText(entry: WireCase, port: number): string {
  const headers = Object.entries(entry.headers ?? {})
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  const length = entry.body === undefined ? "" : `content-length: ${Buffer.byteLength(entry.body)}\r\n`;
  const host = entry.host ?? `127.0.0.1:${port}`;
  return `${entry.method} ${entry.path} HTTP/1.1\r\nhost: ${host}\r\n${headers}${length}connection: close\r\n\r\n${entry.body ?? ""}`;
}

/** Sends `text` and resolves with everything the host wrote before it closed (or was cut off after an upgrade). */
export function exchange(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = NodeNet.connect({ host: "127.0.0.1", port }, () => socket.write(text));
    const done = (): void => resolve(Buffer.concat(chunks).toString("latin1"));
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      // A completed upgrade never ends by itself: its head is the whole answer.
      if (Buffer.concat(chunks).toString("latin1").startsWith("HTTP/1.1 101") && Buffer.concat(chunks).includes("\r\n\r\n")) {
        socket.destroy();
      }
    });
    socket.on("close", done);
    socket.on("error", done);
  });
}

/** Values made at random by either host, and the listener's own port. */
function normalize(body: string): string {
  return body
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/[0-9a-f]{64}/g, "<hex>")
    .replace(/[A-Za-z0-9_-]{40,}/g, "<token>")
    .replace(/"humanCode":"[A-Za-z0-9_-]{10}"/g, '"humanCode":"<code>"')
    .replace(/\b1[0-9]{12}\b/g, "<ms>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
}

export function shape(answer: string): WireShape {
  const split = answer.indexOf("\r\n\r\n");
  const head = split < 0 ? answer : answer.slice(0, split);
  const lines = head.split("\r\n");
  const headers = lines
    .slice(1)
    .map((line) => {
      const colon = line.indexOf(":");
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()] as const;
    })
    .filter(([name]) => KEPT.has(name))
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  let body = split < 0 ? "" : answer.slice(split + 4);
  if (/\r\ntransfer-encoding:\s*chunked/i.test(head)) {
    let rest = body;
    body = "";
    for (;;) {
      const lineEnd = rest.indexOf("\r\n");
      const size = Number.parseInt(rest.slice(0, lineEnd), 16);
      if (lineEnd < 0 || !Number.isFinite(size) || size === 0) break;
      body += rest.slice(lineEnd + 2, lineEnd + 2 + size);
      rest = rest.slice(lineEnd + 2 + size + 2);
    }
  }
  return { status: lines[0]?.split(" ")[1] ?? "", headers, body: normalize(body) };
}
