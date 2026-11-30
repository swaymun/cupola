// The replay's own observations, written as the raw records the Rust host's recorder writes
// (crates/wonderd/src/oracle_record.rs), so tests/oracle/tools/normalize.ts reads them unchanged.
// The host under test has no recorder inside: every record here is something its client saw.
import * as Crypto from "node:crypto";
import * as Zlib from "node:zlib";

import type { ObservedConnection, Observer } from "../../../../../tests/oracle/tools/observe.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type RawRecord = { seq: number; kind: string; [key: string]: Json };

const MAX_BODY_BYTES = 1024 * 1024;
const CREDENTIAL_HEADERS = new Set(["cookie", "authorization", "x-wonder-loopback-capability", "x-wonder-csrf"]);
const KEPT_REQUEST_HEADERS = new Set([
  "host",
  "origin",
  "content-type",
  "upgrade",
  "accept",
  "range",
  "if-none-match",
  "x-wonder-history-view",
  "x-wonder-agent-families",
  "x-wonder-revision",
  "x-wonder-preview-conversation",
  "x-wonder-preview-cookie",
  "x-wonder-oracle-barrier",
]);

/** A body as the recorder writes it: JSON when it parses, else text, else its length and SHA-256. */
export function bodyValue(bytes: Uint8Array): Json {
  if (bytes.length === 0) return null;
  const digest = (): Json => ({
    bytes: bytes.length,
    sha256: Crypto.createHash("sha256").update(bytes).digest("hex"),
  });
  if (bytes.length > MAX_BODY_BYTES) return digest();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return digest();
  }
  try {
    return { json: JSON.parse(text) as Json };
  } catch {
    return { text };
  }
}

/** The body of an `http.request` result: base64, and raw deflate when the caller asked for it. */
function bridgeBody(result: { [key: string]: Json }): Json {
  const encoded = result.body;
  if (typeof encoded !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    return null;
  }
  const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
  if (result.bodyEncoding === "deflate-raw") {
    try {
      return bodyValue(new Uint8Array(Zlib.inflateRawSync(bytes)));
    } catch {
      return bodyValue(bytes);
    }
  }
  return bodyValue(bytes);
}

/** Request headers as the recorder keeps them: credentials by presence, the host's own by value. */
export function recordedRequestHeaders(headers: Readonly<Record<string, string>>): { [key: string]: Json } {
  const recorded: { [key: string]: Json } = {};
  for (const [given, value] of Object.entries(headers)) {
    const name = given.toLowerCase();
    if (CREDENTIAL_HEADERS.has(name)) recorded[name] = "<present>";
    else if (KEPT_REQUEST_HEADERS.has(name) || name.startsWith("mcp-")) recorded[name] = value;
  }
  return recorded;
}

export interface HttpExchange {
  readonly started: number;
  readonly method: string;
  /** Path and query, as sent. */
  readonly path: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestBody: Uint8Array;
  readonly status: number;
  /** Lower-case names; a header sent more than once keeps every value. */
  readonly responseHeaders: Readonly<Record<string, string | ReadonlyArray<string>>>;
  /** `undefined` for an answer whose bytes are a stream (an upgrade, an event stream). */
  readonly responseBody: Uint8Array | undefined;
}

interface Tracked {
  readonly id: number;
  readonly transport: string;
  /** `http.request` and other calls awaiting their answer: id (as JSON text) to method and params. */
  readonly pending: Map<string, { method: string; params: Json }>;
  /** Ids of the replay's own barrier calls in flight (as JSON text). */
  readonly silent: Set<string>;
  /** Frames the host sent other than an error with no id (its one answer to a session it refuses). */
  answers: number;
}

/**
 * Request ids of the host's stop sequence (`stop_child` in crates/wonderd/src/computer_sessions.rs:
 * `control.releaseAll`, then `stop`). The host has stopped reading its helper by then, so the
 * helper's answers to these two are in no recording, though a tee beside the helper sees them.
 */
const HELPER_STOP_IDS: ReadonlyArray<Json> = [98, 99];

const sortKeys = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]!);
    return out;
  }
  return value;
};

/** What the replay asks of the driver's connections to wait for the host (run.ts). */
export type Quiesce = () => Promise<void>;

/** Collects one scenario's observations in the order this client saw them. */
export class Observations implements Observer {
  readonly #quiesce: Quiesce;
  constructor(quiesce: Quiesce = async () => undefined) {
    this.#quiesce = quiesce;
  }

  beforeCall(): Promise<void> {
    return this.#quiesce();
  }

  /**
   * Runs `send` (which sends a call at once) without noting that call or its answer: the
   * replay's own barrier calls are no part of the scenario, and a connection's last record
   * decides where its end is placed.
   */
  silently<T>(send: () => T): T {
    this.#silent = true;
    try {
      return send();
    } finally {
      this.#silent = false;
    }
  }
  #silent = false;

  readonly records: RawRecord[] = [];
  #seq = 0;
  #connections = 0;
  readonly #tracked = new Map<ObservedConnection, Tracked>();

  #write(kind: string, connection: number | undefined, fields: { [key: string]: Json }): void {
    this.#seq += 1;
    this.records.push({ seq: this.#seq, kind, ...(connection === undefined ? {} : { connection }), ...fields });
  }

  /** Where an exchange that starts now begins among the other records. */
  httpStarted(): number {
    return this.#seq;
  }

  http(exchange: HttpExchange): void {
    const names = Object.keys(exchange.requestHeaders).map((name) => name.toLowerCase());
    const upgrade = names.includes("upgrade");
    const contentType = exchange.responseHeaders["content-type"];
    const streamed =
      exchange.responseBody === undefined ||
      exchange.status === 101 ||
      (typeof contentType === "string" && contentType.startsWith("text/event-stream"));
    const responseHeaders: { [key: string]: Json } = {};
    for (const [name, value] of Object.entries(exchange.responseHeaders)) {
      responseHeaders[name] = typeof value === "string" ? value : [...value];
    }
    this.#write("http", undefined, {
      startSeq: exchange.started,
      transport: "http",
      caller: names.includes("x-wonder-loopback-capability") ? "owner" : names.includes("cookie") ? "device" : "none",
      method: exchange.method,
      path: exchange.path,
      requestHeaders: recordedRequestHeaders(exchange.requestHeaders),
      requestBody: upgrade ? null : bodyValue(exchange.requestBody),
      status: exchange.status,
      responseHeaders,
      responseBody: streamed ? { stream: true } : bodyValue(exchange.responseBody),
    });
  }

  opened(connection: ObservedConnection, transport: "rpc" | "rpc-sealed", authority: "owner" | "device"): void {
    const tracked: Tracked = { id: ++this.#connections, transport, pending: new Map(), silent: new Set(), answers: 0 };
    this.#tracked.set(connection, tracked);
    this.#write("connection.open", tracked.id, { transport, authority });
  }

  sent(connection: ObservedConnection, text: string): void {
    const tracked = this.#tracked.get(connection);
    if (tracked === undefined) return;
    let frame: Json;
    try {
      frame = JSON.parse(text) as Json;
    } catch {
      this.#write("rpc.invalid", tracked.id, { text });
      return;
    }
    const fields = frame !== null && typeof frame === "object" && !Array.isArray(frame) ? frame : {};
    const method = fields.method;
    const id = fields.id;
    if (this.#silent) {
      tracked.silent.add(JSON.stringify(id));
      return;
    }
    if (typeof method === "string" && id !== undefined && id !== null) {
      const params = fields.params ?? null;
      tracked.pending.set(JSON.stringify(id), { method, params });
      this.#write("rpc.call", tracked.id, { id, method, params });
    } else {
      this.#write("rpc.invalid", tracked.id, { frame });
    }
  }

  received(connection: ObservedConnection, text: string): void {
    const tracked = this.#tracked.get(connection);
    if (tracked === undefined) return;
    let parsed: Json;
    try {
      parsed = JSON.parse(text) as Json;
    } catch {
      tracked.answers += 1;
      return;
    }
    const frame = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    if (!(frame.error !== undefined && (frame.id ?? null) === null)) tracked.answers += 1;
    if (typeof frame.method === "string") {
      this.#write("rpc.notify", tracked.id, { method: frame.method, params: frame.params ?? null });
      return;
    }
    const id = frame.id ?? null;
    if (tracked.silent.delete(JSON.stringify(id))) return;
    const asked = tracked.pending.get(JSON.stringify(id));
    tracked.pending.delete(JSON.stringify(id));
    const method = asked?.method ?? null;
    if (frame.error !== undefined) {
      this.#write("rpc.error", tracked.id, { id, method, error: frame.error });
      return;
    }
    const result = frame.result;
    if (result === undefined) {
      this.#write("rpc.result", tracked.id, { id, method });
      return;
    }
    if (method === "http.request") {
      const params = asked?.params;
      const asObject = (value: Json | undefined): { [key: string]: Json } =>
        value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
      const answer = asObject(result);
      const request = asObject(params);
      this.#write("rpc.result", tracked.id, {
        id,
        method,
        http: {
          method: request.method ?? null,
          path: request.path ?? null,
          status: answer.status ?? null,
          contentType: answer.contentType ?? null,
          errorCode: answer.errorCode ?? null,
          bodyEncoding: answer.bodyEncoding ?? null,
          body: bridgeBody(answer),
        },
      });
      return;
    }
    this.#write("rpc.result", tracked.id, { id, method, result });
  }

  closed(connection: ObservedConnection, byClient: boolean): void {
    const tracked = this.#tracked.get(connection);
    if (tracked === undefined) return;
    this.#tracked.delete(connection);
    if (tracked.transport === "rpc-sealed" && tracked.answers === 0 && !byClient) {
      // The host ended a sealed socket having sent nothing but an error with no id: it refused
      // the session (crates/wonderd/src/rpc/sealed.rs), and for the host this connection never
      // opened (FORMAT.md, "Not recorded").
      for (let index = this.records.length - 1; index >= 0; index -= 1) {
        if (this.records[index]!.connection === tracked.id) this.records.splice(index, 1);
      }
      return;
    }
    this.#write("connection.close", tracked.id, {});
  }

  /** One line of a computer helper's stdio, as the tee beside the helper saw it. */
  helper(to: "helper" | "host", line: string): void {
    let message: Json;
    try {
      message = { json: JSON.parse(line) as Json };
    } catch {
      message = bodyValue(new TextEncoder().encode(line));
    }
    const json = message !== null && typeof message === "object" && !Array.isArray(message) ? message.json : undefined;
    const id = json !== null && typeof json === "object" && !Array.isArray(json) ? json?.id : undefined;
    if (to === "host" && id !== undefined && HELPER_STOP_IDS.includes(id)) return;
    this.#write("helper", undefined, { to, message });
  }

  /**
   * One line per record with keys sorted at every depth, as the Rust recorder writes them
   * (serde_json keeps object keys in order). The normalizer numbers placeholders in the order it
   * meets values, so the key order is part of the raw format.
   */
  lines(): string[] {
    return this.records.map((record) => JSON.stringify(sortKeys(record)));
  }
}
