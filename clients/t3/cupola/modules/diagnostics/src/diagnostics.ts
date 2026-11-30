// @effect-diagnostics nodeBuiltinImport:off -- batches are files in the data folder, named by SHA-256, as in Rust.
/**
 * Content-free diagnostics from paired developer builds. Never enters chat history.
 *
 * Ported from crates/wonderd/src/diagnostics.rs: the batch shape (serde, `deny_unknown_fields`),
 * `valid`, `ingest`, `persist` and `prune`. A batch is stored as
 * `<data dir>/diagnostics/<sha256(device id)>-<batch id>.json`, the same bytes the Rust host wrote,
 * so a store left by the Rust host keeps answering retries the same way.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Decode, Http, Serde } from "@cupola/module-rpc-core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** crates/wonderd/src/diagnostics.rs MAX_BATCH: the route's body limit. */
export const MAX_BATCH = 256 * 1024;
/** crates/wonderd/src/diagnostics.rs MAX_STORAGE */
export const MAX_STORAGE = 200 * 1024 * 1024;
/** crates/wonderd/src/diagnostics.rs RETENTION_MS */
export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export class DiagnosticsIoError extends Schema.TaggedError<DiagnosticsIoError>()("DiagnosticsIoError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

// ----- the batch, as serde reads and writes it -----

/** `uuid::Uuid::parse_str`: simple, hyphenated, braced or URN form, hex in either case. */
export function parseUuid(text: string): string | undefined {
  let hex: string | undefined;
  const hyphenated = (value: string): string | undefined =>
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value)
      ? value.replaceAll("-", "")
      : undefined;
  if (/^[0-9a-fA-F]{32}$/.test(text)) hex = text;
  else if (text.length === 36) hex = hyphenated(text);
  else if (text.length === 38 && text.startsWith("{") && text.endsWith("}")) hex = hyphenated(text.slice(1, -1));
  else if (text.length === 45 && text.startsWith("urn:uuid:")) hex = hyphenated(text.slice(9));
  if (hex === undefined) return undefined;
  const lower = hex.toLowerCase();
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
}

/** A UUID in a form `parseUuid` takes, kept hyphenated and lower case. */
const uuid: Decode.De<string> = Decode.map(
  Schema.String.check(Schema.makeFilter((text) => parseUuid(text) !== undefined || "Expected a UUID")),
  (text) => parseUuid(text) ?? text,
);

/** An object of numbers, as a map with its keys in byte order. */
const metricsMap: Decode.De<ReadonlyMap<string, number>> = Decode.map(
  Schema.Record(Schema.String, Decode.F64),
  (entries) => new Map(Serde.sortedKeys(entries).map((key) => [key, entries[key]!] as const)),
);

/** crates/wonderd/src/diagnostics.rs Frame */
const FrameDe = Decode.strict({ binaryUUID: uuid, offset: Decode.U64 });

/** crates/wonderd/src/diagnostics.rs Event */
const EventDe = Decode.strict({
  operation: Schema.String,
  phase: Schema.String,
  elapsedMs: Decode.F64,
  durationMs: Decode.F64,
  count: Decode.U64,
  bytes: Decode.U64,
  metrics: Decode.withDefault(metricsMap, () => new Map<string, number>()),
  frames: Decode.withDefault(Schema.Array(FrameDe), () => []),
});

/** crates/wonderd/src/diagnostics.rs Batch, as serde reads it. */
export const batchFromValue = Decode.strict({
  version: Decode.U32,
  id: uuid,
  sessionId: uuid,
  profile: Schema.String,
  build: Schema.String,
  appVersion: Schema.String,
  deviceModel: Schema.String,
  osVersion: Schema.String,
  events: Schema.Array(EventDe),
});

export type Batch = Decode.Type<typeof batchFromValue>;

/**
 * `serde_json::to_value(batch)`: what is stored, and what a retry is compared with. Empty
 * `metrics` and `frames` are left out (`skip_serializing_if`); `f64`s are written as floats.
 */
export function batchToValue(batch: Batch): Serde.Writable {
  return {
    version: batch.version,
    id: batch.id,
    sessionId: batch.sessionId,
    profile: batch.profile,
    build: batch.build,
    appVersion: batch.appVersion,
    deviceModel: batch.deviceModel,
    osVersion: batch.osVersion,
    events: batch.events.map((event) => ({
      operation: event.operation,
      phase: event.phase,
      elapsedMs: new Serde.Float(event.elapsedMs),
      durationMs: new Serde.Float(event.durationMs),
      count: event.count,
      bytes: event.bytes,
      metrics:
        event.metrics.size === 0
          ? undefined
          : Object.fromEntries([...event.metrics].map(([key, value]) => [key, new Serde.Float(value)])),
      frames:
        event.frames.length === 0
          ? undefined
          : event.frames.map((frame) => ({ binaryUUID: frame.binaryUUID, offset: frame.offset })),
    })),
  };
}

const OPERATIONS: ReadonlySet<string> = new Set([
  "launch",
  "chat.open",
  "activity.expand",
  "detail.expand",
  "history.load",
  "scroll.bottom",
  "project.create",
  "project.archive",
  "network",
  "decode",
  "projection",
  "main.probe",
  "display.gap",
  "memory",
  "session",
  "capture",
  "scenario",
  "system.metric",
  "system.crash",
  "system.hang",
  "system.cpu",
  "system.disk",
]);
const PHASES: ReadonlySet<string> = new Set([
  "duration",
  "readiness.proxy",
  "start",
  "end",
  "interrupted",
  "failed",
  "sample",
]);

/** Only ASCII passes, so the byte length is the string's length. */
const label = (text: string): boolean => /^[A-Za-z0-9.,_\- ]{1,64}$/.test(text);
const metricKey = (key: string): boolean => /^[A-Za-z0-9._[\]]{0,160}$/.test(key);
const nonNegative = (value: number): boolean => Number.isFinite(value) && value >= 0;

/** crates/wonderd/src/diagnostics.rs valid */
export function valid(batch: Batch): boolean {
  return (
    batch.version === 1 &&
    batch.profile === "diagnostics" &&
    label(batch.build) &&
    label(batch.appVersion) &&
    label(batch.deviceModel) &&
    label(batch.osVersion) &&
    batch.events.length > 0 &&
    batch.events.length <= 256 &&
    batch.events.every(
      (event) =>
        OPERATIONS.has(event.operation) &&
        PHASES.has(event.phase) &&
        nonNegative(event.elapsedMs) &&
        nonNegative(event.durationMs) &&
        event.metrics.size <= 128 &&
        event.frames.length <= 128 &&
        [...event.metrics].every(([key, value]) => metricKey(key) && Number.isFinite(value)),
    )
  );
}

// ----- storage -----

const io = <A>(what: string, run: () => A): Effect.Effect<A, DiagnosticsIoError> =>
  Effect.try({ try: run, catch: (cause) => new DiagnosticsIoError({ reason: `${what}: ${String(cause)}` }) });

/** `Path::extension() == "tmp"`: a name with a dot after its first character, ending in `.tmp`. */
const isTemporary = (name: string): boolean => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.slice(dot + 1) === "tmp";
};

/** crates/wonderd/src/diagnostics.rs prune */
export const prune = (
  root: string,
  now: number,
  incoming: number,
  max: number,
  retention: number,
): Effect.Effect<void, DiagnosticsIoError> =>
  io("diagnostics prune", () => {
    const files: Array<{ readonly age: number; readonly size: number; readonly path: string }> = [];
    for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = NodePath.join(root, entry.name);
      const metadata = NodeFS.statSync(path);
      const age = Math.max(0, Math.trunc(metadata.mtimeMs));
      if (Math.max(0, now - age) > retention || isTemporary(entry.name)) {
        NodeFS.rmSync(path);
      } else {
        files.push({ age, size: metadata.size, path });
      }
    }
    files.sort((left, right) => left.age - right.age);
    let total = incoming + files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files) {
      if (total <= max) break;
      NodeFS.rmSync(file.path);
      total -= file.size;
    }
  });

/**
 * crates/wonderd/src/diagnostics.rs persist. True when the batch is stored, or was already stored
 * with the same content (a retry); false when another batch has its id. Synchronous from start to
 * end, so no two run at once (Rust: `WRITE_LOCK`).
 */
export const persist = (
  root: string,
  device: string,
  batch: Batch,
  now: number,
): Effect.Effect<boolean, DiagnosticsIoError> =>
  Effect.gen(function* () {
    yield* io("diagnostics folder", () => NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 }));
    const deviceKey = NodeCrypto.createHash("sha256").update(device, "utf8").digest("hex");
    const path = NodePath.join(root, `${deviceKey}-${batch.id}.json`);
    const payload = Serde.toStringSorted(batchToValue(batch));
    if (yield* io("diagnostics read", () => NodeFS.existsSync(path))) {
      const existing = yield* io("diagnostics read", () => NodeFS.readFileSync(path));
      const parsed = Serde.parseSlice(existing);
      if (Result.isFailure(parsed)) return yield* new DiagnosticsIoError({ reason: parsed.failure.message });
      const value = parsed.success;
      const stored =
        value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float)
          ? (value as { readonly [key: string]: Serde.Value })["batch"]
          : undefined;
      return stored !== undefined && Serde.toStringSorted(stored) === payload;
    }
    const bytes = new TextEncoder().encode(
      Serde.toStringSorted({ receivedAtMs: now, device: deviceKey, batch: batchToValue(batch) }),
    );
    yield* prune(root, now, bytes.length, MAX_STORAGE, RETENTION_MS);
    const temporary = NodePath.join(root, `${deviceKey}-${batch.id}.tmp`);
    yield* io("diagnostics write", () => {
      const file = NodeFS.openSync(temporary, "wx", 0o600);
      try {
        NodeFS.writeFileSync(file, bytes);
        NodeFS.fsyncSync(file);
      } finally {
        NodeFS.closeSync(file);
      }
      NodeFS.renameSync(temporary, path);
    });
    return true;
  });

/**
 * crates/wonderd/src/diagnostics.rs ingest, after axum read the body under the route's limit.
 * Only a paired device sends diagnostics; the computer's owner has none to send.
 */
export const ingest = (
  dataDir: string,
  device: Http.AuthenticatedDevice | undefined,
  body: Uint8Array,
): Effect.Effect<Http.HostResponse> =>
  Effect.gen(function* () {
    if (device === undefined) return Http.status(403);
    if (body.length > MAX_BATCH) return Http.status(413);
    const batch = Decode.fromSlice(batchFromValue, body);
    if (Result.isFailure(batch) || !valid(batch.success)) return Http.status(400);
    const stored = yield* Effect.result(
      persist(NodePath.join(dataDir, "diagnostics"), device.deviceId, batch.success, yield* Clock.currentTimeMillis),
    );
    if (Result.isFailure(stored)) return Http.status(503);
    return stored.success ? Http.jsonValue(200, { accepted: true }) : Http.status(409);
  });
