/**
 * Paired devices, their sessions and single-use action nonces
 * (`cupola_devices`, `cupola_sessions`, `cupola_action_nonces`).
 *
 * Ported from crates/wonder-store/src/lib.rs, one Rust function to one member, same order.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type StoreError, StoreRowNotFoundError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

/** A `u64` kept in an INTEGER column: milliseconds, so always below 2^53. Rust: `stored_expiration`. */
const StoredU64 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

/** crates/wonder-store/src/lib.rs StoredDevice */
export const StoredDevice = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  label: Schema.String,
  publicKeyJwk: Schema.String,
  lastSeenAt: Schema.OptionFromNullOr(Schema.String),
  revokedAt: Schema.OptionFromNullOr(Schema.String),
  sessionExpiresAtMs: Schema.OptionFromNullOr(StoredU64),
  /** Hardware model the device reported when it paired. */
  model: Schema.OptionFromNullOr(Schema.String),
});
export type StoredDevice = typeof StoredDevice.Type;

/** crates/wonder-store/src/lib.rs StoredSession */
export const StoredSession = Schema.Struct({
  tokenHash: Schema.String,
  deviceId: Schema.String,
  csrfHash: Schema.String,
  expiresAtMs: StoredU64,
});
export type StoredSession = typeof StoredSession.Type;

/** crates/wonder-store/src/lib.rs WorkspaceResetResult */
export interface WorkspaceResetResult {
  readonly revokedDeviceIds: ReadonlyArray<string>;
}

export class DeviceStore extends Context.Service<
  DeviceStore,
  {
    /** `upsert_owner_device_with_expiration` with no session expiration. */
    readonly upsertOwnerDevice: (
      id: string,
      label: string,
      publicKeyJwk: string,
      now: string,
    ) => Effect.Effect<void, StoreError>;
    readonly upsertOwnerDeviceWithExpiration: (
      id: string,
      label: string,
      publicKeyJwk: string,
      sessionExpiresAtMs: Option.Option<number>,
      now: string,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Only the host's authenticated local route may create this attribution. It has no pairing key
     * and is excluded from restored remote identities.
     */
    readonly ensureLocalDesktop: (now: string) => Effect.Effect<void, StoreError>;
    readonly listOwnerDevices: Effect.Effect<ReadonlyArray<StoredDevice>, StoreError>;
    readonly setOwnerDeviceModel: (
      deviceId: string,
      model: string,
    ) => Effect.Effect<void, StoreError>;
    /** The most recently active authorized owner device, for work no device started. */
    readonly automationMessageDeviceId: Effect.Effect<Option.Option<string>, StoreError>;
    readonly touchOwnerDevice: (
      deviceId: string,
      lastSeenAt: string,
    ) => Effect.Effect<boolean, StoreError>;
    readonly renameOwnerDevice: (
      deviceId: string,
      label: string,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Pairing a device whose key the host already knows replaces that device: every other row
     * holding the key is disconnected and forgotten (its sessions end), so the owner sees one row
     * per phone. Returns the replaced ids; the host ends their live authority.
     */
    readonly replaceOwnerDevicesWithKey: (
      keepId: string,
      publicKeyJwk: string,
      revokedAt: string,
    ) => Effect.Effect<ReadonlyArray<string>, StoreError>;
    readonly forgetRevokedDevice: (deviceId: string) => Effect.Effect<boolean, StoreError>;
    readonly revokeOwnerDevice: (
      deviceId: string,
      revokedAt: string,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Removes Cupola-owned user data while preserving one active owner device. Fails with
     * `StoreRowNotFoundError` when `keepDeviceId` is not an active owner device. The chat, Project
     * and outside-agent rows the Rust reset also deletes are not in this store.
     */
    readonly resetWorkspace: (
      keepDeviceId: string,
      revokedAt: string,
    ) => Effect.Effect<WorkspaceResetResult, StoreError>;
    readonly insertSession: (
      tokenHash: string,
      deviceId: string,
      csrfHash: string,
      expiresAtMs: number,
      createdAt: string,
    ) => Effect.Effect<void, StoreError>;
    readonly listActiveSessions: (
      nowMs: number,
    ) => Effect.Effect<ReadonlyArray<StoredSession>, StoreError>;
    /** True the first time a nonce is seen. */
    readonly claimActionNonce: (
      nonce: string,
      usedAt: string,
    ) => Effect.Effect<boolean, StoreError>;
  }
>()("@cupola/store/Devices/DeviceStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const transaction = <A>(operation: string, body: Effect.Effect<A, StoreError>) =>
    Sql.transaction(sql, operation, body);

  // crates/wonder-store/src/lib.rs upsert_owner_device_with_expiration
  const upsertOwnerDeviceWithExpiration = Effect.fn("DeviceStore.upsertOwnerDeviceWithExpiration")(
    (
      id: string,
      label: string,
      publicKeyJwk: string,
      sessionExpiresAtMs: Option.Option<number>,
      now: string,
    ) =>
      Sql.execute(
        "upsertOwnerDeviceWithExpiration",
        sql`INSERT INTO cupola_devices (id, label, role, public_key_jwk, created_at, last_seen_at, session_expires_at_ms) VALUES (${id}, ${label}, 'owner', ${publicKeyJwk}, ${now}, ${now}, ${Option.getOrNull(sessionExpiresAtMs)}) ON CONFLICT(id) DO UPDATE SET label = excluded.label, public_key_jwk = excluded.public_key_jwk, last_seen_at = excluded.last_seen_at, session_expires_at_ms = excluded.session_expires_at_ms`,
      ),
  );

  return DeviceStore.of({
    // crates/wonder-store/src/lib.rs upsert_owner_device
    upsertOwnerDevice: Effect.fn("DeviceStore.upsertOwnerDevice")((id, label, publicKeyJwk, now) =>
      upsertOwnerDeviceWithExpiration(id, label, publicKeyJwk, Option.none(), now)),

    upsertOwnerDeviceWithExpiration,

    // crates/wonder-store/src/lib.rs ensure_local_desktop
    ensureLocalDesktop: Effect.fn("DeviceStore.ensureLocalDesktop")((now) =>
      Sql.execute(
        "ensureLocalDesktop",
        sql`INSERT INTO cupola_devices (id, label, role, public_key_jwk, created_at, is_local) VALUES ('wonder-desktop', 'This Mac', 'owner', '{}', ${now}, 1) ON CONFLICT(id) DO NOTHING`,
      )),

    // crates/wonder-store/src/lib.rs list_owner_devices
    listOwnerDevices: Sql.all(
      "listOwnerDevices",
      StoredDevice,
      sql`SELECT id, label, public_key_jwk AS "publicKeyJwk", created_at AS "createdAt", last_seen_at AS "lastSeenAt", revoked_at AS "revokedAt", session_expires_at_ms AS "sessionExpiresAtMs", model FROM cupola_devices WHERE role = 'owner' AND is_local = 0 AND forgotten = 0 ORDER BY created_at ASC`,
    ),

    // crates/wonder-store/src/lib.rs set_owner_device_model
    setOwnerDeviceModel: Effect.fn("DeviceStore.setOwnerDeviceModel")((deviceId, model) =>
      Sql.execute(
        "setOwnerDeviceModel",
        sql`UPDATE cupola_devices SET model = ${model} WHERE id = ${deviceId} AND role = 'owner'`,
      )),

    // crates/wonder-store/src/lib.rs automation_message_device_id
    automationMessageDeviceId: Sql.scalarOptional(
      "automationMessageDeviceId",
      Schema.String,
      sql`SELECT id AS value FROM cupola_devices WHERE role = 'owner' AND revoked_at IS NULL ORDER BY last_seen_at DESC, created_at ASC, id ASC LIMIT 1`,
    ),

    // crates/wonder-store/src/lib.rs touch_owner_device
    touchOwnerDevice: Effect.fn("DeviceStore.touchOwnerDevice")((deviceId, lastSeenAt) =>
      Sql.affected(
        "touchOwnerDevice",
        sql`UPDATE cupola_devices SET last_seen_at = ${lastSeenAt} WHERE id = ${deviceId} AND role = 'owner' AND revoked_at IS NULL`,
      ).pipe(Effect.map((rows) => rows === 1))),

    // crates/wonder-store/src/lib.rs rename_owner_device
    renameOwnerDevice: Effect.fn("DeviceStore.renameOwnerDevice")((deviceId, label) =>
      Sql.affected(
        "renameOwnerDevice",
        sql`UPDATE cupola_devices SET label = ${label} WHERE id = ${deviceId} AND role = 'owner' AND revoked_at IS NULL`,
      ).pipe(Effect.map((rows) => rows === 1))),

    // crates/wonder-store/src/lib.rs replace_owner_devices_with_key
    replaceOwnerDevicesWithKey: Effect.fn("DeviceStore.replaceOwnerDevicesWithKey")((keepId, publicKeyJwk, revokedAt) =>
      transaction(
        "replaceOwnerDevicesWithKey",
        Effect.gen(function* () {
          const replaced = yield* Sql.scalarAll(
            "replaceOwnerDevicesWithKey",
            Schema.String,
            sql`SELECT id AS value FROM cupola_devices WHERE role = 'owner' AND is_local = 0 AND forgotten = 0 AND id != ${keepId} AND public_key_jwk = ${publicKeyJwk}`,
          );
          for (const id of replaced) {
            yield* Sql.execute(
              "replaceOwnerDevicesWithKey",
              sql`UPDATE cupola_devices SET revoked_at = COALESCE(revoked_at, ${revokedAt}), forgotten = 1, label = 'Removed device', public_key_jwk = '{}', last_seen_at = NULL, session_expires_at_ms = NULL WHERE id = ${id}`,
            );
            yield* Sql.execute(
              "replaceOwnerDevicesWithKey",
              sql`DELETE FROM cupola_sessions WHERE device_id = ${id}`,
            );
          }
          return replaced;
        }),
      )),

    // crates/wonder-store/src/lib.rs forget_revoked_device
    forgetRevokedDevice: Effect.fn("DeviceStore.forgetRevokedDevice")((deviceId) =>
      transaction(
        "forgetRevokedDevice",
        Effect.gen(function* () {
          const rows = yield* Sql.affected(
            "forgetRevokedDevice",
            sql`UPDATE cupola_devices SET forgotten = 1, label = 'Removed device', public_key_jwk = '{}', last_seen_at = NULL, session_expires_at_ms = NULL WHERE id = ${deviceId} AND is_local = 0 AND revoked_at IS NOT NULL AND forgotten = 0`,
          );
          if (rows === 1) {
            yield* Sql.execute(
              "forgetRevokedDevice",
              sql`DELETE FROM cupola_sessions WHERE device_id = ${deviceId}`,
            );
          }
          return rows === 1;
        }),
      )),

    // crates/wonder-store/src/lib.rs revoke_owner_device
    // The host changes in-memory authority only after this succeeds. A partial commit would make a
    // retry return false while old sessions could still be authorized by that running host.
    revokeOwnerDevice: Effect.fn("DeviceStore.revokeOwnerDevice")((deviceId, revokedAt) =>
      transaction(
        "revokeOwnerDevice",
        Effect.gen(function* () {
          const rows = yield* Sql.affected(
            "revokeOwnerDevice",
            sql`UPDATE cupola_devices SET revoked_at = ${revokedAt} WHERE id = ${deviceId} AND role = 'owner' AND revoked_at IS NULL`,
          );
          yield* Sql.execute(
            "revokeOwnerDevice",
            sql`DELETE FROM cupola_sessions WHERE device_id = ${deviceId}`,
          );
          return rows === 1;
        }),
      )),

    // crates/wonder-store/src/lib.rs reset_workspace
    resetWorkspace: Effect.fn("DeviceStore.resetWorkspace")((keepDeviceId, revokedAt) =>
      transaction(
        "resetWorkspace",
        Effect.gen(function* () {
          const keepExists = yield* Sql.scalarOptional(
            "resetWorkspace",
            Schema.Number,
            sql`SELECT COUNT(*) AS value FROM cupola_devices WHERE id = ${keepDeviceId} AND role = 'owner' AND revoked_at IS NULL`,
          );
          if (Option.getOrElse(keepExists, () => 0) !== 1) {
            return yield* new StoreRowNotFoundError({ operation: "resetWorkspace" });
          }
          const revokedDeviceIds = yield* Sql.scalarAll(
            "resetWorkspace",
            Schema.String,
            sql`SELECT id AS value FROM cupola_devices WHERE role = 'owner' AND revoked_at IS NULL AND id != ${keepDeviceId} ORDER BY id ASC`,
          );
          yield* Sql.execute(
            "resetWorkspace",
            sql`DELETE FROM cupola_sessions WHERE device_id != ${keepDeviceId}`,
          );
          yield* Sql.execute(
            "resetWorkspace",
            sql`UPDATE cupola_devices SET revoked_at = ${revokedAt} WHERE role = 'owner' AND revoked_at IS NULL AND id != ${keepDeviceId}`,
          );
          // The Rust list, in its order, less the chat, Project, search and outside-agent tables.
          for (const table of [
            "cupola_push_routes",
            "cupola_push_outbox",
            "cupola_push_intents",
            "cupola_action_nonces",
            "cupola_events",
            "cupola_sync_journal",
          ]) {
            yield* Sql.execute("resetWorkspace", sql.unsafe(`DELETE FROM ${table}`));
          }
          yield* Sql.execute(
            "resetWorkspace",
            sql`INSERT INTO cupola_sync_journal(host_epoch, occurred_at, resource, change_kind) SELECT host_epoch, ${revokedAt}, 'workspace', 'reset' FROM cupola_sync_state WHERE singleton = 1`,
          );
          return { revokedDeviceIds };
        }),
      )),

    // crates/wonder-store/src/lib.rs insert_session
    insertSession: Effect.fn("DeviceStore.insertSession")((tokenHash, deviceId, csrfHash, expiresAtMs, createdAt) =>
      Sql.execute(
        "insertSession",
        sql`INSERT INTO cupola_sessions (token_hash, device_id, csrf_hash, expires_at_ms, created_at) VALUES (${tokenHash}, ${deviceId}, ${csrfHash}, ${expiresAtMs}, ${createdAt})`,
      )),

    // crates/wonder-store/src/lib.rs list_active_sessions
    listActiveSessions: Effect.fn("DeviceStore.listActiveSessions")((nowMs) =>
      Sql.all(
        "listActiveSessions",
        StoredSession,
        sql`SELECT s.token_hash AS "tokenHash", s.device_id AS "deviceId", s.csrf_hash AS "csrfHash", s.expires_at_ms AS "expiresAtMs" FROM cupola_sessions s JOIN cupola_devices d ON d.id = s.device_id WHERE s.expires_at_ms > ${nowMs} AND d.revoked_at IS NULL`,
      )),

    // crates/wonder-store/src/lib.rs claim_action_nonce
    claimActionNonce: Effect.fn("DeviceStore.claimActionNonce")((nonce, usedAt) =>
      Sql.affected(
        "claimActionNonce",
        sql`INSERT INTO cupola_action_nonces (nonce, used_at) VALUES (${nonce}, ${usedAt}) ON CONFLICT(nonce) DO NOTHING`,
      ).pipe(Effect.map((rows) => rows === 1))),
  });
});

export const layer = Layer.effect(DeviceStore, make);
