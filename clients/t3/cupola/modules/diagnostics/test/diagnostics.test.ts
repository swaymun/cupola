// @effect-diagnostics nodeBuiltinImport:off -- throwaway folders, as the Rust tests' tempdir.
/**
 * crates/wonderd/src/diagnostics.rs `mod tests`, each test under its Rust name.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Decode, Serde } from "@cupola/module-rpc-core";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  type Batch,
  batchFromValue,
  batchToValue,
  ingest,
  MAX_BATCH,
  MAX_STORAGE,
  persist,
  prune,
  RETENTION_MS,
  valid,
} from "../src/diagnostics.ts";

const nowMs = (): number => Effect.runSync(Clock.currentTimeMillis);

const tempdir = (): { readonly path: string; readonly [Symbol.dispose]: () => void } => {
  const path = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-diagnostics-"));
  return { path, [Symbol.dispose]: () => NodeFS.rmSync(path, { recursive: true, force: true }) };
};

const fromJson = (json: unknown): Result.Result<Batch, Serde.SerdeError> =>
  Decode.fromStr(batchFromValue, JSON.stringify(json));

const unwrap = <A>(result: Result.Result<A, Serde.SerdeError>): A =>
  Result.isSuccess(result) ? result.success : assert.fail(result.failure.message);

/** The Rust test's `batch()`. */
function batchJson(): Record<string, unknown> {
  return {
    version: 1,
    id: NodeCrypto.randomUUID(),
    sessionId: NodeCrypto.randomUUID(),
    profile: "diagnostics",
    build: "12",
    appVersion: "1.0",
    deviceModel: "iPhone15,2",
    osVersion: "26.6.2",
    events: [
      { operation: "activity.expand", phase: "duration", elapsedMs: 1.0, durationMs: 2.0, count: 1, bytes: 0 },
    ],
  };
}
const batch = (): Batch => unwrap(fromJson(batchJson()));

const withEvent = (b: Batch, change: Partial<Batch["events"][number]>): Batch => ({
  ...b,
  events: [{ ...b.events[0]!, ...change }, ...b.events.slice(1)],
});

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

describe("crates/wonderd/src/diagnostics.rs", () => {
  it("retries_are_idempotent_and_conflicts_do_not_overwrite", async () => {
    using dir = tempdir();
    let b = batch();
    assert.isTrue(valid(b));
    assert.isTrue(await run(persist(dir.path, "device", b, nowMs())));
    assert.isTrue(await run(persist(dir.path, "device", b, nowMs())));
    b = withEvent(b, { count: 2n });
    assert.isFalse(await run(persist(dir.path, "device", b, nowMs())));
    assert.strictEqual(NodeFS.readdirSync(dir.path).length, 1);
  });

  it("rejects_content_and_rotates_to_budget", async () => {
    const b = withEvent(batch(), { operation: "secret message" });
    assert.isFalse(valid(b));
    const value = { ...batchJson(), prompt: "secret" };
    assert.isTrue(Result.isFailure(fromJson(value)));
    using dir = tempdir();
    NodeFS.writeFileSync(NodePath.join(dir.path, "old.json"), new Uint8Array(20));
    await run(prune(dir.path, nowMs(), 10, 15, RETENTION_MS));
    assert.strictEqual(NodeFS.readdirSync(dir.path).length, 0);
  });

  it("requires_paired_identity_and_valid_batch", async () => {
    using dir = tempdir();
    const body = new TextEncoder().encode(Serde.toStringSorted(batchToValue(batch())));
    assert.strictEqual((await run(ingest(dir.path, undefined, body))).status, 403);
    const device = { deviceId: "paired-test-device", sessionBinding: "test-session" };
    assert.strictEqual((await run(ingest(dir.path, device, new Uint8Array(MAX_BATCH + 1)))).status, 413);
    assert.strictEqual((await run(ingest(dir.path, device, new TextEncoder().encode("{}")))).status, 400);
  });

  it("rejects_unknown_versions_invalid_metrics_and_excessive_events", () => {
    let b: Batch = { ...batch(), version: 2 };
    assert.isFalse(valid(b));
    b = withEvent(batch(), { durationMs: Number.NaN });
    assert.isFalse(valid(b));
    b = withEvent(batch(), { metrics: new Map([["https://private.example/file", 1]]) });
    assert.isFalse(valid(b));
    b = { ...batch(), events: Array.from({ length: 257 }, () => batch().events[0]!) };
    assert.isFalse(valid(b));
  });

  it("accepts_swift_metrickit_frame_keys", () => {
    const value = batchJson();
    (value.events as Array<Record<string, unknown>>)[0]!.frames = [
      { binaryUUID: NodeCrypto.randomUUID(), offset: 42 },
    ];
    const parsed = unwrap(fromJson(value));
    assert.isTrue(valid(parsed));
    assert.strictEqual(parsed.events[0]!.frames[0]!.offset, 42n);
  });

  it("expired_reports_and_interrupted_temporary_files_are_removed", async () => {
    using dir = tempdir();
    NodeFS.writeFileSync(NodePath.join(dir.path, "old.json"), "{}");
    NodeFS.writeFileSync(NodePath.join(dir.path, "interrupted.tmp"), "{}");
    await run(prune(dir.path, nowMs() + RETENTION_MS + 1000, 0, MAX_STORAGE, RETENTION_MS));
    assert.strictEqual(NodeFS.readdirSync(dir.path).length, 0);
  });
});
