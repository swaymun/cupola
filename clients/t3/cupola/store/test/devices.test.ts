/**
 * crates/wonder-store/src/lib.rs `mod tests`, the device, session and workspace-reset cases.
 * Each test carries its Rust name.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { DeviceStore } from "../src/Devices.ts";
import { layerFile, layerMemory } from "../src/testing.ts";
import { count, temporaryDatabase } from "./helpers.ts";


describe("devices and sessions (crates/wonder-store/src/lib.rs)", () => {
  it.effect("local_desktop_is_not_a_remote_pairing_identity", () =>
    Effect.gen(function* () {
      const store = yield* DeviceStore;
      yield* store.ensureLocalDesktop("now");
      yield* store.ensureLocalDesktop("later");
      assert.deepStrictEqual(yield* store.listOwnerDevices, []);
      // Rust then inserts a chat message attributed to it; chats are T3's. What that proved, that
      // the row exists once and keeps its first timestamp, is checked directly.
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly created_at: string; readonly is_local: number }>`
        SELECT created_at, is_local FROM cupola_devices WHERE id = 'wonder-desktop'
      `;
      assert.deepStrictEqual(rows, [{ created_at: "now", is_local: 1 }]);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("owner_devices_and_active_sessions_survive_store_reopen", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const EXPIRES_AT_MS = 4_000_000_000_000;
      yield* Effect.gen(function* () {
        const store = yield* DeviceStore;
        yield* store.upsertOwnerDevice("device-1", "Chrome", '{"kty":"EC"}', "now");
        yield* store.insertSession("token-hash", "device-1", "csrf-hash", EXPIRES_AT_MS, "now");
      }).pipe(Effect.provide(layerFile(filename)));
      yield* Effect.gen(function* () {
        const reopened = yield* DeviceStore;
        const devices = yield* reopened.listOwnerDevices;
        assert.strictEqual(devices.length, 1);
        assert.deepStrictEqual(devices[0]!.lastSeenAt, Option.some("now"));
        assert.strictEqual(
          (yield* reopened.listActiveSessions(EXPIRES_AT_MS - 1_000))[0]!.tokenHash,
          "token-hash",
        );
        assert.deepStrictEqual(yield* reopened.listActiveSessions(EXPIRES_AT_MS), []);
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  it.effect("automation_messages_use_the_most_recent_active_owner_device", () =>
    Effect.gen(function* () {
      const store = yield* DeviceStore;
      yield* store.upsertOwnerDevice("older", "Older", "{}", "2026-09-01T00:00:00Z");
      yield* store.upsertOwnerDevice("newer", "Newer", "{}", "2026-09-02T00:00:00Z");
      assert.deepStrictEqual(yield* store.automationMessageDeviceId, Option.some("newer"));
      yield* store.revokeOwnerDevice("newer", "2026-09-02T01:00:00Z");
      assert.deepStrictEqual(yield* store.automationMessageDeviceId, Option.some("older"));
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("owner_device_rename_persists_without_invalidating_session", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const store = yield* DeviceStore;
        yield* store.upsertOwnerDevice("device-1", "Chrome", "{}", "now");
        yield* store.insertSession("token-hash", "device-1", "csrf-hash", 2_000, "now");

        assert.isTrue(yield* store.renameOwnerDevice("device-1", "Phone"));
        assert.isFalse(yield* store.renameOwnerDevice("missing", "Other"));
        assert.strictEqual((yield* store.listOwnerDevices)[0]!.label, "Phone");
        assert.strictEqual((yield* store.listActiveSessions(1_000)).length, 1);
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  it.effect("forgotten_devices_are_hidden_but_keep_history_references", () =>
    Effect.gen(function* () {
      const store = yield* DeviceStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.upsertOwnerDevice("old-phone", "Phone", "{}", "now");
      const direct = yield* Effect.exit(
        sql`UPDATE cupola_devices SET forgotten = 1 WHERE id = 'old-phone'`,
      );
      assert.strictEqual(direct._tag, "Failure");
      assert.isFalse(yield* store.forgetRevokedDevice("old-phone"));
      yield* store.revokeOwnerDevice("old-phone", "later");
      assert.isTrue(yield* store.forgetRevokedDevice("old-phone"));
      assert.isFalse(yield* store.forgetRevokedDevice("old-phone"));
      assert.isFalse(yield* store.forgetRevokedDevice("missing"));
      assert.deepStrictEqual(yield* store.listOwnerDevices, []);
      assert.strictEqual(yield* count("cupola_devices", "id = 'old-phone'"), 1);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("owner_device_revoke_invalidates_all_sessions", () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      yield* Effect.gen(function* () {
        const store = yield* DeviceStore;
        yield* store.upsertOwnerDevice("device-1", "Chrome", "{}", "now");
        yield* store.insertSession("token-one", "device-1", "csrf-one", 2_000, "now");
        yield* store.insertSession("token-two", "device-1", "csrf-two", 2_000, "now");

        assert.isTrue(yield* store.revokeOwnerDevice("device-1", "revoked"));
        assert.deepStrictEqual(yield* store.listActiveSessions(1_000), []);
        assert.isFalse(yield* store.renameOwnerDevice("device-1", "Renamed revoked device"));
      }).pipe(Effect.provide(layerFile(filename)));
    }).pipe(Effect.scoped),
  );

  // Rust seeds a Project, a child task and outside-agent (MCP) access, and checks they are gone.
  // Those tables are not in this store (chats are T3's; MCP access is T3's), so
  // this keeps the device half, on the tables the reset still clears here.
  it.effect("workspace_reset_preserves_one_device_and_removes_user_data", () =>
    Effect.gen(function* () {
      const store = yield* DeviceStore;
      yield* store.upsertOwnerDevice("keep", "Current", "{}", "now");
      yield* store.upsertOwnerDevice("revoke", "Old", "{}", "now");
      yield* store.insertSession("keep-token", "keep", "csrf", 4_000_000_000_000, "now");
      yield* store.insertSession("revoke-token", "revoke", "csrf", 4_000_000_000_000, "now");
      assert.isTrue(yield* store.claimActionNonce("nonce-1", "now"));

      // A rejected reset must leave the workspace intact.
      const rejected = yield* Effect.flip(store.resetWorkspace("missing-owner", "reset"));
      assert.strictEqual(rejected._tag, "StoreRowNotFoundError");
      assert.strictEqual(yield* count("cupola_sessions"), 2);
      assert.strictEqual(yield* count("cupola_action_nonces"), 1);

      const reset = yield* store.resetWorkspace("keep", "reset");
      assert.deepStrictEqual(reset.revokedDeviceIds, ["revoke"]);
      assert.strictEqual(yield* count("cupola_action_nonces"), 0);
      assert.deepStrictEqual(
        (yield* store.listActiveSessions(1_000)).map((session) => session.tokenHash),
        ["keep-token"],
      );
      const devices = yield* store.listOwnerDevices;
      assert.strictEqual(devices.length, 2);
      assert.isTrue(devices.some((d) => d.id === "keep" && Option.isNone(d.revokedAt)));
      assert.isTrue(
        devices.some((d) => d.id === "revoke" && Option.getOrNull(d.revokedAt) === "reset"),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the claim is single use (crates/wonderd's action tests cover it there).
  it.effect("claim_action_nonce is single use", () =>
    Effect.gen(function* () {
      const store = yield* DeviceStore;
      assert.isTrue(yield* store.claimActionNonce("n", "1"));
      assert.isFalse(yield* store.claimActionNonce("n", "2"));
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the u64 columns refuse a negative stored value (Rust: `stored_expiration`).
  it.effect("a negative stored expiration is a decode error", () =>
    Effect.gen(function* () {
      const store = yield* DeviceStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.upsertOwnerDeviceWithExpiration("d", "D", "{}", Option.some(5), "now");
      assert.deepStrictEqual(
        (yield* store.listOwnerDevices)[0]!.sessionExpiresAtMs,
        Option.some(5),
      );
      yield* sql`UPDATE cupola_devices SET session_expires_at_ms = -1 WHERE id = 'd'`;
      const error = yield* Effect.flip(store.listOwnerDevices);
      assert.strictEqual(error._tag, "StoreDecodeError");
    }).pipe(Effect.provide(layerMemory)),
  );
});
