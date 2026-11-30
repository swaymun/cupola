/**
 * devices, sessions, action_nonces: the final shape after wonder-store migrations 0001, 0025, 0026,
 * 0039, 0053, 0118 and 0139, and the journal triggers of 0058.
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_devices (
    id TEXT PRIMARY KEY NOT NULL,
    label TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role = 'owner'),
    public_key_jwk TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    session_expires_at_ms INTEGER,
    is_local INTEGER NOT NULL DEFAULT 0 CHECK (is_local IN (0, 1)),
    forgotten INTEGER NOT NULL DEFAULT 0 CHECK (forgotten IN (0, 1) AND (forgotten = 0 OR (revoked_at IS NOT NULL AND is_local = 0))),
    model TEXT
  )`,
  `CREATE TABLE cupola_sessions (
    token_hash TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL REFERENCES cupola_devices(id),
    csrf_hash TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX cupola_sessions_expires_at ON cupola_sessions(expires_at_ms)`,
  `CREATE TABLE cupola_action_nonces (
    nonce TEXT PRIMARY KEY,
    used_at TEXT NOT NULL
  )`,
  `CREATE INDEX cupola_action_nonces_used_at ON cupola_action_nonces(used_at)`,
  // A device's identity changing invalidates what clients hold; last_seen_at and model do not.
  `CREATE TRIGGER cupola_sync_devices_insert AFTER INSERT ON cupola_devices BEGIN
    INSERT INTO cupola_sync_journal(host_epoch, occurred_at, conversation_id, resource, change_kind)
    SELECT host_epoch, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, 'devices', 'insert'
    FROM cupola_sync_state WHERE singleton = 1;
  END`,
  `CREATE TRIGGER cupola_sync_devices_update AFTER UPDATE ON cupola_devices
  WHEN OLD.label IS NOT NEW.label
    OR OLD.role IS NOT NEW.role
    OR OLD.public_key_jwk IS NOT NEW.public_key_jwk
    OR OLD.revoked_at IS NOT NEW.revoked_at
    OR OLD.session_expires_at_ms IS NOT NEW.session_expires_at_ms
    OR OLD.is_local IS NOT NEW.is_local
    OR OLD.forgotten IS NOT NEW.forgotten
  BEGIN
    INSERT INTO cupola_sync_journal(host_epoch, occurred_at, conversation_id, resource, change_kind)
    SELECT host_epoch, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, 'devices', 'update'
    FROM cupola_sync_state WHERE singleton = 1;
  END`,
  `CREATE TRIGGER cupola_sync_devices_delete AFTER DELETE ON cupola_devices BEGIN
    INSERT INTO cupola_sync_journal(host_epoch, occurred_at, conversation_id, resource, change_kind)
    SELECT host_epoch, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, 'devices', 'delete'
    FROM cupola_sync_state WHERE singleton = 1;
  END`,
]);
