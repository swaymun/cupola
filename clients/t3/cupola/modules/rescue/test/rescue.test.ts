// @effect-diagnostics nodeBuiltinImport:off -- throwaway data folders and database files, as the Rust tests' tempdir.
/**
 * crates/wonderd/src/rescue.rs `mod tests`, each test under its Rust name. The device store is
 * Cupola's (`cupola_devices` in T3's database file), opened read-only per request as Rust opened
 * `wonder.sqlite3`.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { Devices, type Errors } from "@cupola/store";
import * as StoreTesting from "@cupola/store/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { filled, publicJwk, sign } from "../../../api/test/helpers.ts";
import { validateHttpContract } from "../../host-status/test/contract.ts";
import {
  RESCUE_WINDOW_MS,
  type RescueCommand,
  type RescueState,
  type RescueStatus,
  rescuePath,
  transcriptBytes,
} from "../src/protocol.ts";
import { Redactor } from "../src/redaction.ts";
import {
  MAX_BODY_BYTES,
  redactedLogTail,
  RESTART_LIMIT,
  RESTART_WINDOW_MS,
  Rescue,
  type RescueHost,
} from "../src/rescue.ts";

const HOST_ID = "0b9a3a30-4e0c-4c6a-9d19-1f6f3f5c2a11";
const STORE = "store.sqlite";

const openStore = (path: string) => ManagedRuntime.make(StoreTesting.layerFile(path));

class FakeHost implements RescueHost {
  restarts = 0;
  status(): RescueStatus {
    return { state: "gaveUp", lastExit: "exit status: 1", crashCount: 6, version: "test" };
  }
  requestRestart(): RescueState {
    this.restarts += 1;
    return "starting";
  }
}

const jwk = (key: Uint8Array): string => JSON.stringify(publicJwk(key));

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Readonly<Record<string, string>>;
}

class Fixture {
  readonly dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-rescue-"));
  readonly host = new FakeHost();
  readonly clock = { now: 1_800_000_000_000 };
  readonly key = filled(11, 32);
  store: ReturnType<typeof openStore> | undefined;
  rescue: Rescue;
  #nonce = 0;

  /** A paired device "phone" whose store is open, as it is while the daemon runs. */
  static async make(): Promise<Fixture> {
    const fixture = new Fixture();
    const store = openStore(NodePath.join(fixture.dir, STORE));
    fixture.store = store;
    await store.runPromise(
      Effect.gen(function* () {
        // T3's connection keeps its database in WAL mode (persistence/Sqlite.ts), as Rust's store did.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const devices = yield* Devices.DeviceStore;
        yield* devices.upsertOwnerDevice("phone", "Phone", jwk(fixture.key), "now");
      }),
    );
    NodeFS.writeFileSync(NodePath.join(fixture.dir, "host-installation-id"), `${HOST_ID}\n`);
    NodeFS.mkdirSync(NodePath.join(fixture.dir, "logs"));
    return fixture;
  }

  private constructor() {
    this.rescue = this.rescueAt(this.dir);
  }

  rescueAt(dir: string, now: () => number = () => this.clock.now): Rescue {
    return new Rescue({
      dataDir: dir,
      logDir: NodePath.join(dir, "logs"),
      storePath: NodePath.join(dir, STORE),
      host: this.host,
      now: Effect.sync(now),
    });
  }

  async devices<A>(run: (devices: Devices.DeviceStore["Service"]) => Effect.Effect<A, Errors.StoreError>): Promise<A> {
    const store = this.store ?? assert.fail("the store is closed");
    return store.runPromise(
      Effect.gen(function* () {
        return yield* run(yield* Devices.DeviceStore);
      }),
    );
  }

  async closeStore(): Promise<void> {
    await this.store?.dispose();
    this.store = undefined;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.closeStore();
    NodeFS.rmSync(this.dir, { recursive: true, force: true });
  }

  freshNonce(): string {
    const nonce = `nonce-${String(this.#nonce).padStart(16, "0")}`;
    this.#nonce += 1;
    return nonce;
  }

  body(command: RescueCommand, device: string, key: Uint8Array, nonce: string, issued: number): Record<string, unknown> {
    return {
      deviceId: device,
      actionNonce: nonce,
      issuedAtMs: issued,
      signature: sign(key, transcriptBytes(command, device, HOST_ID, nonce, BigInt(issued))),
    };
  }

  signed(command: RescueCommand): Record<string, unknown> {
    return this.body(command, "phone", this.key, this.freshNonce(), this.clock.now);
  }

  /** One request through the endpoint's router. */
  async send(rescue: Rescue, method: string, path: string, body?: string): Promise<Answer> {
    const response = await Effect.runPromise(
      rescue.handle({
        method,
        path,
        headers: { "content-type": "application/json" },
        body: new TextEncoder().encode(body ?? ""),
      }),
    );
    const text = new TextDecoder().decode(response.body);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return {
      status: response.status,
      body: parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {},
      headers: Object.fromEntries(response.headers),
    };
  }

  post(command: RescueCommand, body: unknown): Promise<Answer> {
    return this.send(this.rescue, "POST", rescuePath(command), JSON.stringify(body));
  }
}

const TIMEOUT = { timeout: 30_000 };

describe("crates/wonderd/src/rescue.rs", () => {
  it("rescue_status_answers_a_paired_device_while_the_store_is_closed", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    await fixture.closeStore();
    const { status, body } = await fixture.post("status", fixture.signed("status"));
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.strictEqual(body["state"], "gaveUp");
    assert.strictEqual(body["crashCount"], 6);
    assert.strictEqual(body["lastExit"], "exit status: 1");
  });

  it("rescue_rejects_an_unpaired_device", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const stranger = filled(12, 32);
    const body = fixture.body("restart", "stranger", stranger, fixture.freshNonce(), fixture.clock.now);
    const answer = await fixture.post("restart", body);
    assert.deepStrictEqual([answer.status, answer.body["error"]], [401, "unauthorized"]);
    assert.strictEqual(fixture.host.restarts, 0);
  });

  it("rescue_rejects_a_revoked_device", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const body = fixture.signed("restart");
    assert.isTrue(await fixture.devices((devices) => devices.revokeOwnerDevice("phone", "now")));
    const answer = await fixture.post("restart", body);
    assert.deepStrictEqual([answer.status, answer.body["error"]], [401, "unauthorized"]);
    assert.strictEqual(fixture.host.restarts, 0);
  });

  it("rescue_rejects_an_expired_device_session", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    await fixture.devices((devices) =>
      devices.upsertOwnerDeviceWithExpiration(
        "phone",
        "Phone",
        jwk(fixture.key),
        Option.some(fixture.clock.now - 1),
        "now",
      ),
    );
    assert.strictEqual((await fixture.post("status", fixture.signed("status"))).status, 401);
  });

  // SQLite's INTEGER affinity also permits TEXT/REAL. Corrupt expirations must neither break this
  // independent recovery endpoint nor become a permanent authorization through a sign cast.
  it("rescue_rejects_corrupt_device_expirations", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const connection = new NodeSqlite.DatabaseSync(NodePath.join(fixture.dir, STORE));
    try {
      for (const invalid of ["-1", "not an integer", "1.5"]) {
        connection.prepare("UPDATE cupola_devices SET session_expires_at_ms=? WHERE id='phone'").run(invalid);
        const { status } = await fixture.post("restart", fixture.signed("restart"));
        assert.strictEqual(status, 401, `expiration ${invalid}`);
        assert.strictEqual(fixture.host.restarts, 0);
      }
    } finally {
      connection.close();
    }
  });

  it("rescue_rejects_a_bad_signature", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    // Signed by another key, signed for another command, and altered.
    const other = filled(13, 32);
    const wrongKey = fixture.body("restart", "phone", other, fixture.freshNonce(), fixture.clock.now);
    const wrongCommand = fixture.signed("status");
    const altered = { ...fixture.signed("restart"), issuedAtMs: fixture.clock.now + 1 };
    for (const body of [wrongKey, wrongCommand, altered]) {
      const answer = await fixture.post("restart", body);
      assert.deepStrictEqual([answer.status, answer.body["error"]], [401, "unauthorized"]);
    }
    assert.strictEqual(fixture.host.restarts, 0);
  });

  it("rescue_rejects_a_replayed_request_and_a_stale_one", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const body = fixture.signed("restart");
    const first = await fixture.post("restart", body);
    const replay = await fixture.post("restart", body);
    assert.deepStrictEqual([first.status, replay.status], [200, 401], JSON.stringify(replay.body));
    assert.strictEqual(fixture.host.restarts, 1);

    const old = fixture.body("status", "phone", fixture.key, fixture.freshNonce(), fixture.clock.now - RESCUE_WINDOW_MS - 1);
    const stale = await fixture.post("status", old);
    assert.deepStrictEqual([stale.status, stale.body["error"]], [401, "stale"]);
    const future = fixture.body("status", "phone", fixture.key, fixture.freshNonce(), fixture.clock.now + RESCUE_WINDOW_MS + 1);
    assert.strictEqual((await fixture.post("status", future)).status, 401);
  });

  it("rescue_nonces_are_remembered_only_for_requests_that_verified", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const nonce = fixture.freshNonce();
    const stranger = filled(14, 32);
    // A forged request must not burn the nonce of the real one.
    const forged = fixture.body("status", "phone", stranger, nonce, fixture.clock.now);
    assert.strictEqual((await fixture.post("status", forged)).status, 401);
    const real = fixture.body("status", "phone", fixture.key, nonce, fixture.clock.now);
    assert.strictEqual((await fixture.post("status", real)).status, 200);
    // Replayed after the window has passed, it is stale instead.
    fixture.clock.now += RESCUE_WINDOW_MS + 1;
    assert.strictEqual((await fixture.post("status", real)).status, 401);
  });

  it("rescue_restart_is_rate_limited_and_recovers", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    for (let count = 0; count < RESTART_LIMIT; count += 1) {
      const { status, body } = await fixture.post("restart", fixture.signed("restart"));
      assert.strictEqual(status, 200, JSON.stringify(body));
      assert.deepStrictEqual(body, { accepted: true, state: "starting" });
      fixture.clock.now += 1000;
    }
    const { status, body } = await fixture.post("restart", fixture.signed("restart"));
    assert.strictEqual(status, 429);
    assert.strictEqual(body["error"], "rate_limited");
    // The first of the three was 3 s ago.
    assert.strictEqual(body["retryAfterSeconds"], (RESTART_WINDOW_MS - 3000) / 1000);
    assert.strictEqual(fixture.host.restarts, RESTART_LIMIT);
    // Reads are not held back by it.
    assert.strictEqual((await fixture.post("status", fixture.signed("status"))).status, 200);
    fixture.clock.now += RESTART_WINDOW_MS;
    assert.strictEqual((await fixture.post("restart", fixture.signed("restart"))).status, 200);
  });

  it("rescue_serves_only_its_three_commands", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const body = JSON.stringify(fixture.signed("status"));
    for (const path of ["/api/v1/rescue/shell", "/api/v1/rescue/../status", "/api/v1/rescue", "/readyz"]) {
      assert.strictEqual((await fixture.send(fixture.rescue, "POST", path, body)).status, 404, path);
    }
    assert.strictEqual((await fixture.send(fixture.rescue, "GET", "/api/v1/rescue/status")).status, 405);
    // An unknown field is refused rather than ignored, and so is a huge body.
    const extra = { ...fixture.signed("status"), path: "/etc/passwd" };
    assert.strictEqual((await fixture.post("status", extra)).status, 400);
    const huge = { ...fixture.signed("status"), signature: "x".repeat(MAX_BODY_BYTES) };
    assert.strictEqual((await fixture.post("status", huge)).status, 413);
    const short = { ...fixture.signed("status"), actionNonce: "short" };
    assert.strictEqual((await fixture.post("status", short)).status, 400);
  });

  it("rescue_diagnostics_returns_status_and_redacted_log_lines", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    NodeFS.writeFileSync(
      NodePath.join(fixture.dir, "logs/wonderd.jsonl"),
      [
        `{"event":"started","sessionToken":"hunter2"}`,
        "plain line token=abc123 and more",
        "pair https://x.example/#secret=zzz",
        `{"event":"home_route_started","dataDirectory":"/Users/someone/.cupola","address":"192.168.1.37:4778","hostKeyPin":"eVElSlnYFU0FW3yplln9VSohSzzUCozRr30qraB6qlE"}`,
      ].join("\n"),
    );
    const { status, body } = await fixture.post("diagnostics", fixture.signed("diagnostics"));
    assert.strictEqual(status, 200, JSON.stringify(body));
    assert.strictEqual((body["status"] as Record<string, unknown>)["state"], "gaveUp");
    const text = JSON.stringify(body["logLines"]);
    for (const secret of ["hunter2", "abc123", "zzz"]) assert.notInclude(text, secret);
    // The triage file's rules also apply: no home folder, address or key pin.
    for (const value of ["someone", "192.168.1.37", "eVElSlnYFU0FW3"]) assert.notInclude(text, value);
    assert.strictEqual((body["logLines"] as ReadonlyArray<string>).length, 4);
    assert.isTrue(text.includes("started") && text.includes("and more"));
  });

  it("rescue_answers_match_the_protocol_schemas", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    validateHttpContract("rescueStatus", (await fixture.post("status", fixture.signed("status"))).body);
    validateHttpContract("rescueRestartResponse", (await fixture.post("restart", fixture.signed("restart"))).body);
    validateHttpContract("rescueDiagnostics", (await fixture.post("diagnostics", fixture.signed("diagnostics"))).body);
    validateHttpContract("rescueError", (await fixture.post("status", { deviceId: "x" })).body);
    validateHttpContract("rescueRequest", fixture.signed("status"));
  });

  // The daemon crashed with committed rows only in the write-ahead log: the files as a killed
  // process leaves them (database, -wal, -shm, copied while the store is still open) answer a phone.
  it("rescue_reads_the_device_store_a_crashed_daemon_left_behind", TIMEOUT, async () => {
    await using fixture = await Fixture.make();
    const copy = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-rescue-copy-"));
    try {
      for (const name of [STORE, `${STORE}-wal`, `${STORE}-shm`, "host-installation-id"]) {
        try {
          NodeFS.copyFileSync(NodePath.join(fixture.dir, name), NodePath.join(copy, name));
        } catch (error) {
          assert.isTrue(name.endsWith("-shm"), `${name}: ${String(error)}`);
        }
      }
      const rescue = fixture.rescueAt(copy, () => 1_800_000_000_000);
      const answer = await fixture.send(rescue, "POST", rescuePath("status"), JSON.stringify(fixture.signed("status")));
      assert.strictEqual(answer.status, 200, JSON.stringify(answer.body));
    } finally {
      NodeFS.rmSync(copy, { recursive: true, force: true });
    }
  });

  it("rescue_log_tail_keeps_the_newest_lines_of_a_large_log", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-rescue-log-"));
    try {
      const path = NodePath.join(dir, "wonderd.jsonl");
      let text = "";
      for (let index = 0; index < 20_000; index += 1) text += `{"index":${index},"pad":"${"x".repeat(40)}"}\n`;
      NodeFS.writeFileSync(path, text);
      const none = new Redactor(undefined, [], []);
      let lines = redactedLogTail(path, 5, none, true);
      assert.strictEqual(lines.length, 5);
      assert.include(lines[4], `"index":19999`, JSON.stringify(lines));
      assert.deepStrictEqual(redactedLogTail(NodePath.join(dir, "missing"), 5, none, true), []);
      const unnamed = NodePath.join(dir, "devices.jsonl");
      NodeFS.writeFileSync(unnamed, `{"msg":"Device Maria's iPhone 15 connected"}\n{"msg":"tick"}\n`);
      lines = redactedLogTail(unnamed, 5, none, false);
      assert.strictEqual(lines.length, 2);
      assert.isTrue(lines[0]!.startsWith("<line omitted"), JSON.stringify(lines));
      assert.include(lines[1], "tick", JSON.stringify(lines));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
