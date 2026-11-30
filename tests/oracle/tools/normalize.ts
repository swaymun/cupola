// The oracle normalizer: turns one raw recording (the JSONL the Rust host writes with
// CUPOLA_ORACLE_RECORD, crates/wonderd/src/oracle_record.rs) into canonical records whose volatile
// values are stable placeholders. A replay of the port normalizes its own observations with this
// same code and compares line by line. Rules and schema: tests/oracle/FORMAT.md.
import { groupOfHttp, groupOfRpc } from "./groups.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Rec = { [key: string]: Json };

export interface Options {
  /** Literal text to a placeholder name, e.g. the host's temporary folder to `root`. Longest first. */
  readonly literals?: Readonly<Record<string, string>>;
}

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const LOOPBACK_PORT = /(127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})\b/g;
const PRIVATE_IP = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?::(\d{2,5}))?\b/g;
const TEMP_PATH = /\/(?:tmp|var\/folders|private\/var\/folders|private\/tmp)\/[A-Za-z0-9._\-/]*/g;
/** Milliseconds since 1970 between 2020 and 2040, as a number or digits. */
const isEpochMs = (value: number) => value >= 1_577_836_800_000 && value < 2_208_988_800_000;
const isEpochSeconds = (value: number) => value >= 1_577_836_800 && value < 2_208_988_800;

/**
 * Keys whose string value is a credential or random value however it looks: bound as a whole, and
 * replaced wherever the same text appears inside another string (a pairing link carries its
 * secret and key pin).
 */
const SECRET_KEY =
  /(token|secret|signature|nonce|csrf|challengeId|capability|hostKey|pin|clientKey|serverKey|humanCode|grant|verifier|sessionBinding|subscriptionId|cursor|etag)$/i;
/**
 * The code a person compares at pairing (`code`), which no key rule above names: six digits, typed
 * with or without the space (`123456`, `123 456`), or the 12 hex characters of the Rust host's
 * recordings.
 */
const SIX_DIGIT_CODE = /^[0-9]{3} ?[0-9]{3}$/;
const isSecret = (key: string, value: string) =>
  value !== "<present>" &&
  ((SECRET_KEY.test(key) && value.length >= 6) ||
    (key === "code" && (/^[0-9A-F]{12}$/.test(value) || SIX_DIGIT_CODE.test(value))));
/** Keys whose number is a clock reading or a measured duration. */
const TIME_KEY = /(AtMs|At|Ms|Millis|Seconds|Secs|Timestamp|Time|Elapsed|Duration|Uptime|Age)$/;
/** Keys whose value is kept exactly: content hashes of deterministic bytes and fixed identifiers. */
const KEPT_KEY = /^(sha256|bodySha256|method|kind|type|error|errorCode|state|status|group|route|transport)$/;
/** Keys whose number names a process or port of this run. */
/**
 * A pairing link's secret (`…/pair#secret=…&offerId=…`). The offer's answer names only its first
 * ten characters (`humanCode`), so until a device claims the link nothing else in a recording
 * holds the whole secret under a key.
 */
const LINK_SECRET = /[#&]secret=([A-Za-z0-9_-]{16,})(?=&|$)/g;
/** The typed pairing code: the host compares it without regard to case. */
const HUMAN_CODE_KEY = /humanCode$/i;
const PORT_KEY = /port$/i;
const PID_KEY = /^(pid|processId)$/i;

/** One recording's placeholder table: the same value always gets the same placeholder. */
export class Bindings {
  readonly #bound = new Map<string, string>();
  readonly #counts = new Map<string, number>();
  readonly #literals: ReadonlyArray<readonly [string, string]>;
  /** Set while a terminal record is written: byte offsets into a shell's output are not stable. */
  terminal = false;
  /** Set while a record of the recovery route is written (FORMAT.md, "Deliberate limits"). */
  rescue = false;
  /** Secret-keyed values seen anywhere in the recording, longest first, for substring replacement. */
  #secrets: string[] = [];
  /** What a secret is bound as, where that is not its own text: a typed pairing code in upper case. */
  readonly #boundAs = new Map<string, string>();

  constructor(options: Options = {}) {
    this.#literals = Object.entries(options.literals ?? {})
      .filter(([literal]) => literal !== "")
      .sort((a, b) => b[0].length - a[0].length);
  }

  bind(kind: string, value: string): string {
    const key = `${kind}\u0000${value}`;
    let placeholder = this.#bound.get(key);
    if (placeholder === undefined) {
      const next = (this.#counts.get(kind) ?? 0) + 1;
      this.#counts.set(kind, next);
      placeholder = `<${kind}:${next}>`;
      this.#bound.set(key, placeholder);
    }
    return placeholder;
  }

  #secret(value: string): string {
    return this.bind("secret", this.#boundAs.get(value) ?? value);
  }

  /** First pass: remember every secret-keyed string so later text containing it is replaced too. */
  collect(value: Json, key = ""): void {
    if (typeof value === "string") {
      // Six digits are bound as a whole value only: as a substring they would match ids and numbers.
      const shortCode = key === "code" && SIX_DIGIT_CODE.test(value);
      if (isSecret(key, value) && !shortCode && !this.#secrets.includes(value)) this.#secrets.push(value);
      if (shortCode) this.#boundAs.set(value, value.replace(" ", ""));
      // One code however it was typed: the host's own spelling and a client's upper case are
      // the same placeholder, whether or not this run's code happens to have a lower-case letter.
      if (HUMAN_CODE_KEY.test(key) && isSecret(key, value)) this.#boundAs.set(value, value.toUpperCase());
      // A link's secret is a secret as a whole, claimed or not. Otherwise an unclaimed link is
      // its `humanCode` followed by a remainder that the pattern rules judge on its looks.
      for (const [, secret] of value.matchAll(LINK_SECRET)) {
        if (!this.#secrets.includes(secret!)) this.#secrets.push(secret!);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) this.collect(item, key);
    } else if (value !== null && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) this.collect(item, name);
    }
  }

  seal(): void {
    this.#secrets.sort((a, b) => b.length - a.length);
  }

  text(input: string, key = ""): string {
    if (KEPT_KEY.test(key) || input === "<present>") return input;
    if (isSecret(key, input)) return this.#secret(input);
    // What the driver typed into a terminal is its own text, kept readable.
    if (this.terminal && key === "data") return input;
    // Standard base64 (with `/`, `+` or padding) is judged as a whole: a path is not base64.
    if (/^[A-Za-z0-9+/]{20,}={0,2}$/.test(input) && /[+/=]/.test(input) && looksRandom(input)) {
      return this.bind("token", input);
    }
    let text = input;
    for (const [literal, name] of this.#literals) text = text.split(literal).join(`<${name}>`);
    for (const secret of this.#secrets) {
      if (text.includes(secret)) text = text.split(secret).join(this.#secret(secret));
    }
    text = text.replace(UUID, (match) => this.bind("uuid", match.toLowerCase()));
    text = text.replace(ISO_TIME, "<time>");
    text = text.replace(LOOPBACK_PORT, (_, host: string, port: string) => `${host}:${this.bind("port", port)}`);
    text = text.replace(PRIVATE_IP, (match: string, port: string | undefined) => {
      const address = port === undefined ? match : match.slice(0, -port.length - 1);
      return this.bind("lan-ip", address) + (port === undefined ? "" : `:${this.bind("port", port)}`);
    });
    text = text.replace(TEMP_PATH, (match) => this.bind("tmp", match));
    // What is left is split at anything a random value cannot contain; each piece is judged alone.
    return text.replace(/[A-Za-z0-9_-]{13,}/g, (piece, offset: number, whole: string) => {
      // Inside a placeholder already.
      if (whole.lastIndexOf("<", offset) > whole.lastIndexOf(">", offset)) return piece;
      if (/^\d{13}$/.test(piece) && isEpochMs(Number(piece))) return "<time-ms>";
      if (/^[0-9a-f]{16,}$/.test(piece) || /^[0-9A-F]{16,}$/.test(piece)) return this.bind("hex", piece.toLowerCase());
      if (piece.length >= 20 && looksRandom(piece)) return this.bind("token", piece);
      return piece;
    });
  }

  number(value: number, key: string): Json {
    if (Number.isInteger(value)) {
      // How many bytes a shell has written by now depends on the clock.
      if (this.terminal && (/offset$/i.test(key) || key === "sequence")) return "<offset>";
      // How long a rate limit still runs depends on when its first request was made.
      if (this.rescue && key === "retryAfterSeconds") return "<seconds>";
      if (isEpochMs(value)) return "<time-ms>";
      if (TIME_KEY.test(key) && isEpochSeconds(value)) return "<time-s>";
      if (PORT_KEY.test(key) && value >= 1024) return this.bind("port", String(value));
      if (PID_KEY.test(key)) return this.bind("pid", String(value));
    }
    return value;
  }

  value(value: Json, key = ""): Json {
    if (typeof value === "string") return this.text(value, key);
    if (typeof value === "number") return this.number(value, key);
    // The tail of the daemon's own log: which lines, and what they say, differs from run to run.
    if (this.rescue && key === "logLines" && Array.isArray(value)) return value.length === 0 ? [] : ["<log-lines>"];
    if (Array.isArray(value)) return value.map((item) => this.value(item, key));
    if (value !== null && typeof value === "object") {
      const out: Rec = {};
      for (const [name, item] of Object.entries(value)) out[this.text(name)] = this.value(item, name);
      return out;
    }
    return value;
  }
}

/** Base64 or base64url text with the mix of characters random bytes give, and no word shape. */
function looksRandom(piece: string): boolean {
  const body = piece.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_+/-]+$/.test(body)) return false;
  const classes =
    Number(/[A-Z]/.test(body)) + Number(/[a-z]/.test(body)) + Number(/[0-9]/.test(body)) + Number(/[_+/-]/.test(body));
  if (classes < 3) return lettersLookRandom(body);
  // Words joined by `-` or `_` (identifiers, file names, slugs) are not random.
  const words = body.split(/[-_/+]/).filter((word) => word !== "");
  const wordy = words.every((word) => /^([A-Z]?[a-z]+|[A-Z]+|\d+|[a-z]+\d+|v\d+)$/.test(word));
  return !wordy;
}

/**
 * About 1 in 7000 random 32-byte values in base64url has no digit, `-` or `_` (a pairing key's `y`,
 * say). Such a run of letters is random when it is long, mixes cases about evenly and repeats little;
 * identifiers are mostly lower case, and a repeated fixture pattern has few distinct letters.
 */
function lettersLookRandom(body: string): boolean {
  if (body.length < 32 || !/^[A-Za-z]+$/.test(body)) return false;
  const upper = (body.match(/[A-Z]/g) ?? []).length / body.length;
  return upper >= 0.25 && upper <= 0.75 && new Set(body).size >= 16;
}

const sortKeys = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Rec = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]!);
    return out;
  }
  return value;
};

/** One canonical line: keys sorted, so equal records are equal text. */
export const line = (record: Rec): string => JSON.stringify(sortKeys(record));

/** Response headers that say something about the contract; the rest (date, lengths) are dropped. */
const KEPT_RESPONSE_HEADERS = new Set([
  "content-type",
  "cache-control",
  "location",
  "retry-after",
  "set-cookie",
  "x-wonder-error",
  "www-authenticate",
  "content-disposition",
  "x-content-type-options",
  "content-security-policy",
  "referrer-policy",
  "x-wonder-preview-sha256",
  "mcp-session-id",
]);

/** The header a driver sends on a request that only waits for the host (FORMAT.md, "Barriers"). */
export const BARRIER_HEADER = "x-wonder-oracle-barrier";
/** The same for an RPC call: its `id` is a string that starts with this. */
export const BARRIER_ID = "barrier-";
const isBarrier = (record: { [key: string]: Json }) =>
  (record.kind === "http" && BARRIER_HEADER in ((record.requestHeaders as Rec | undefined) ?? {})) ||
  (typeof record.id === "string" && record.id.startsWith(BARRIER_ID));

interface Raw extends Rec {
  seq: number;
  kind: string;
}

/**
 * Canonical records of one raw recording, in canonical order.
 *
 * Order is the host's own (`seq`), except what the host does on its own clock: a notification, a
 * helper line or a connection's end recorded while an exchange was in flight is placed after that
 * exchange, and each run of such records is ordered by lane (connection, then helper), keeping
 * the host's order inside a lane.
 */
export function normalize(rawLines: ReadonlyArray<string>, options: Options = {}): Rec[] {
  const raw: Raw[] = rawLines.filter((text) => text.trim() !== "").map((text) => JSON.parse(text) as Raw);
  // A host stopped right after a client left has not written that connection's end yet (it
  // waits up to a second for its writer). Every connection ends in the canonical records.
  const ended = new Set(raw.filter((record) => record.kind === "connection.close").map((record) => record.connection));
  let lastSeq = raw.reduce((highest, record) => Math.max(highest, record.seq), 0);
  for (const record of [...raw]) {
    if (record.kind === "connection.open" && !ended.has(record.connection)) {
      raw.push({ seq: ++lastSeq, kind: "connection.close", connection: record.connection! });
    }
  }
  const connections = new Map<number, { transport: string; authority: string }>();
  for (const record of raw) {
    if (record.kind === "connection.open") {
      connections.set(record.connection as number, {
        transport: String(record.transport),
        authority: String(record.authority),
      });
    }
  }

  // Exchanges: an RPC call until its answer, an HTTP request from its first byte to its answer.
  const callStart = new Map<string, number>();
  const spans: Array<{ start: number; end: number }> = [];
  for (const record of raw) {
    if (isBarrier(record)) continue;
    const key = `${record.connection}\u0000${JSON.stringify(record.id)}`;
    if (record.kind === "rpc.call") callStart.set(key, record.seq);
    else if (record.kind === "rpc.result" || record.kind === "rpc.error") {
      const start = callStart.get(key);
      if (start !== undefined) spans.push({ start, end: record.seq });
      callStart.delete(key);
    } else if (record.kind === "http" && typeof record.startSeq === "number") {
      spans.push({ start: record.startSeq, end: record.seq });
    }
  }
  const floating = (kind: string) => kind === "rpc.notify" || kind === "connection.close";
  const lastOfConnection = new Map<number, number>();
  const position = (record: Raw): number => {
    if (!floating(record.kind)) return record.seq;
    // A connection's end follows the last thing recorded on it, wherever the host noticed it.
    if (record.kind === "connection.close") return lastOfConnection.get(record.connection as number) ?? record.seq;
    let at = record.seq;
    // Chains of overlapping exchanges are followed to their last end.
    for (let moved = true; moved; ) {
      moved = false;
      for (const span of spans) {
        if (span.start < at && at < span.end) {
          at = span.end;
          moved = true;
        }
      }
    }
    return at;
  };
  const lane = (record: Raw): number =>
    !floating(record.kind)
      ? -1
      : record.kind === "connection.close"
        ? Number.MAX_SAFE_INTEGER
        : (record.connection as number);
  for (const record of raw) {
    if (typeof record.connection === "number" && record.kind !== "connection.close") {
      const at = position(record);
      lastOfConnection.set(record.connection, Math.max(at, lastOfConnection.get(record.connection) ?? 0));
    }
  }
  const ordered = raw
    .filter((record) => record.kind !== "recording" && record.kind !== "helper")
    .filter((record) => !isBarrier(record))
    .map((record) => ({ record, at: position(record), lane: lane(record) }))
    .sort((a, b) => a.at - b.at || a.lane - b.lane || a.record.seq - b.record.seq);

  // Helper stdio runs on its own clock beside the HTTP calls that cause it, so it is a transcript
  // of its own after everything else: each request the host wrote, then what the helper answered
  // and pushed before its next answer (FORMAT.md, "Helper transcript").
  const toHelper = raw.filter((record) => record.kind === "helper" && record.to === "helper");
  const replies: Raw[][] = toHelper.map(() => []);
  const before: Raw[] = [];
  const answered = new Set<number>();
  let last = -1;
  for (const record of raw) {
    if (record.kind !== "helper" || record.to !== "host") continue;
    const id = ((record.message as Rec | null)?.json as Rec | undefined)?.id;
    let anchor = last;
    if (id !== undefined && id !== null) {
      anchor = toHelper.findIndex(
        (request, index) =>
          !answered.has(index) &&
          request.seq < record.seq &&
          JSON.stringify(((request.message as Rec | null)?.json as Rec | undefined)?.id) === JSON.stringify(id),
      );
      if (anchor >= 0) answered.add(anchor);
    } else if (anchor < 0) {
      // No answer yet (a worker whose lines carry no id): the request written last before it.
      for (let index = 0; index < toHelper.length && toHelper[index]!.seq < record.seq; index += 1) anchor = index;
    }
    if (anchor < 0) before.push(record);
    else replies[anchor]!.push(record);
    last = anchor;
  }
  const helperTranscript: Raw[] = [...before];
  toHelper.forEach((request, index) => helperTranscript.push(request, ...replies[index]!));
  for (const record of helperTranscript) ordered.push({ record, at: Number.MAX_SAFE_INTEGER, lane: 0 });

  const bindings = new Bindings(options);
  for (const { record } of ordered) bindings.collect(record);
  bindings.seal();

  const out: Rec[] = [];
  /** Terminals (connection and id) whose output has been recorded since their last attach. */
  const streaming = new Set<string>();
  const attaching = new Map<string, string>();
  const names = new Map<Json | undefined, string>();
  const connectionName = (id: Json | undefined) => {
    if (!names.has(id)) names.set(id, `c${names.size + 1}`);
    return names.get(id)!;
  };
  for (const { record } of ordered) {
    const connection = connections.get(record.connection as number);
    // A terminal record: a `terminal.*` method, or a terminal route over HTTP or the bridge.
    bindings.terminal =
      (typeof record.method === "string" && record.method.startsWith("terminal.")) ||
      [record.path, (record.http as Rec | undefined)?.path, (record.params as Rec | null)?.path].some(
        (path) => typeof path === "string" && /\/terminals(\/|$)/.test(path),
      );
    bindings.rescue = typeof record.path === "string" && /^\/api\/v1\/rescue(\/|$)/.test(record.path);
    switch (record.kind) {
      case "connection.open":
        out.push({
          kind: "open",
          conn: connectionName(record.connection),
          transport: record.transport!,
          authority: record.authority!,
          group: record.transport === "rpc-sealed" ? "sealed" : "rpc-core",
        });
        break;
      case "connection.close":
        out.push({
          kind: "close",
          conn: connectionName(record.connection),
          group: connection?.transport === "rpc-sealed" ? "sealed" : "rpc-core",
        });
        break;
      case "rpc.call": {
        const method = String(record.method);
        const params = record.params as Rec | null;
        if (method === "terminal.attach") {
          attaching.set(`${record.connection}\u0000${JSON.stringify(record.id)}`, String(params?.terminalId));
        }
        out.push({
          kind: "call",
          conn: connectionName(record.connection),
          transport: connection?.transport ?? "rpc",
          authority: connection?.authority ?? "owner",
          id: record.id!,
          method,
          params: bindings.value(params ?? null),
          group: groupOfRpc(method, params),
          // The route an `http.request` carries, as a template of the host's route table.
          ...(method === "http.request" && typeof params?.path === "string"
            ? { route: groupOfHttp(String(params.method ?? "GET"), params.path).route }
            : {}),
        });
        break;
      }
      case "rpc.result":
      case "rpc.error": {
        const attached = attaching.get(`${record.connection}\u0000${JSON.stringify(record.id)}`);
        if (attached !== undefined) streaming.delete(`${record.connection}\u0000${attached}`);
        const method = record.method === null || record.method === undefined ? null : String(record.method);
        const http = record.http as Rec | undefined;
        const answer: Rec = {
          kind: record.kind === "rpc.error" ? "error" : "result",
          conn: connectionName(record.connection),
          id: record.id ?? null,
          method,
          group:
            method === null
              ? "rpc-core"
              : groupOfRpc(method, http === undefined ? null : { method: http.method!, path: http.path! }),
        };
        if (record.kind === "rpc.error") answer.error = bindings.value(record.error ?? null);
        else if (http !== undefined) answer.http = bindings.value(http);
        else answer.result = bindings.value(record.result ?? null);
        out.push(answer);
        break;
      }
      case "rpc.notify": {
        const method = String(record.method);
        let params = record.params ?? null;
        if (method === "terminal.output" && params !== null && typeof params === "object" && !Array.isArray(params)) {
          // A shell's bytes arrive in chunks cut by the clock, so only the fact that output
          // streams is kept: the first `terminal.output` after each attach, without its bytes.
          params = { ...params, data: "<output>" };
          const stream = `${record.connection}\u0000${String((params as Rec).terminalId)}`;
          if (streaming.has(stream)) break;
          streaming.add(stream);
        }
        out.push({
          kind: "notify",
          conn: connectionName(record.connection),
          method,
          params: bindings.value(params),
          group: method.startsWith("terminal.") ? "terminal" : "events",
        });
        break;
      }
      case "rpc.invalid":
        out.push({
          kind: "invalid",
          conn: connectionName(record.connection),
          frame: bindings.value(record.frame ?? record.text ?? null),
          group: "rpc-core",
        });
        break;
      case "http": {
        const path = String(record.path);
        const method = String(record.method);
        const { group, route } = groupOfHttp(method, path);
        const headers: Rec = {};
        for (const [name, value] of Object.entries((record.responseHeaders as Rec | undefined) ?? {})) {
          if (KEPT_RESPONSE_HEADERS.has(name)) headers[name] = bindings.value(value, name);
        }
        const requestHeaders: Rec = {};
        for (const [name, value] of Object.entries((record.requestHeaders as Rec | undefined) ?? {})) {
          if (name === "accept") continue;
          requestHeaders[name] = bindings.value(value, name);
        }
        out.push({
          kind: "http",
          transport: "http",
          caller: record.caller!,
          method,
          path: bindings.text(path),
          route,
          requestHeaders,
          requestBody: bindings.value(record.requestBody ?? null),
          status: record.status!,
          responseHeaders: headers,
          responseBody: bindings.value(record.responseBody ?? null),
          group,
        });
        break;
      }
      case "helper":
        out.push({
          kind: "helper",
          to: record.to!,
          message: bindings.value(record.message ?? null),
          group: "computer-sessions",
        });
        break;
      default:
        throw new Error(`Unknown raw record kind: ${record.kind}`);
    }
  }
  return out.map((record, index) => ({ n: index + 1, ...record }));
}
