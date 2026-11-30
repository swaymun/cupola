/**
 * push_registrations, push_routes, push_intents, push_outbox, push_presence, push_suppressed: the
 * final shape after wonder-store migrations 0071, 0072, 0097, 0098, 0099 and 0104. Live Activity
 * state has no table of its own (0110's token table was dropped by 0155): it is read from these.
 *
 * Left behind with the chat tables:
 * - `push_approval` (0097, on `approvals`) and `push_question` (0071, on `async_questions`), which
 *   record an intent when a chat table gets a pending request;
 * - `chat_notification_mute` (on `project_conversations`), which cancels a muted chat's pending
 *   deliveries;
 * - `deleted_chat_blocks_push_intents` (0149), which reads `deleted_project_chats`.
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_push_registrations (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES cupola_devices(id),
    endpoint TEXT NOT NULL, sender_secret TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0, revoke_attempts INTEGER NOT NULL DEFAULT 0,
    next_revoke INTEGER NOT NULL DEFAULT 0,
    preview_key TEXT
  )`,
  `CREATE UNIQUE INDEX cupola_push_active_device ON cupola_push_registrations(device_id) WHERE revoked=0`,
  `CREATE TABLE cupola_push_routes (id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES cupola_devices(id), conversation_id TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
  `CREATE TABLE cupola_push_intents (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('completed','attention')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), distributed INTEGER NOT NULL DEFAULT 0,
    preview_body TEXT
  )`,
  `CREATE TABLE cupola_push_outbox (
    id TEXT PRIMARY KEY, registration_id TEXT NOT NULL REFERENCES cupola_push_registrations(id) ON DELETE CASCADE,
    intent_id INTEGER NOT NULL REFERENCES cupola_push_intents(id) ON DELETE CASCADE,
    route_id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL, kind TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE(registration_id,intent_id)
  )`,
  `CREATE INDEX cupola_push_due ON cupola_push_outbox(state,next_attempt)`,
  // conversation_id: NULL is an older phone that reports no conversation (everything stays quiet
  // while it is in front); '' is a newer phone with no conversation open.
  `CREATE TABLE cupola_push_presence (
    device_id TEXT PRIMARY KEY REFERENCES cupola_devices(id) ON DELETE CASCADE,
    issued_at_ms INTEGER NOT NULL,
    foreground_until_ms INTEGER NOT NULL,
    conversation_id TEXT
  )`,
  `CREATE TABLE cupola_push_suppressed (
    intent_id INTEGER NOT NULL REFERENCES cupola_push_intents(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES cupola_devices(id) ON DELETE CASCADE,
    PRIMARY KEY(intent_id,device_id)
  )`,
  `CREATE TRIGGER cupola_push_revoke_device AFTER UPDATE OF revoked_at ON cupola_devices
  WHEN NEW.revoked_at IS NOT NULL
  BEGIN
    UPDATE cupola_push_registrations SET revoked=1 WHERE device_id=NEW.id;
    UPDATE cupola_push_outbox SET state='cancelled' WHERE registration_id IN (SELECT id FROM cupola_push_registrations WHERE device_id=NEW.id) AND state='pending';
  END`,
  // A finished or failed reply, or a turn that ended with an outcome Wonder cannot read. An
  // uncertain receipt without a turn (a send whose delivery is unknown) sends nothing.
  `CREATE TRIGGER cupola_push_event AFTER INSERT ON cupola_events
  WHEN EXISTS(SELECT 1 FROM cupola_push_registrations WHERE revoked=0)
    AND json_extract(NEW.payload_json,'$.conversationId') IS NOT NULL
    AND json_extract(NEW.payload_json,'$.event.type')='message_state'
    AND (json_extract(NEW.payload_json,'$.event.data.state') IN ('completed','failed')
      OR (json_extract(NEW.payload_json,'$.event.data.state')='uncertain'
        AND COALESCE(json_extract(NEW.payload_json,'$.turnId'),'')!=''))
  BEGIN
    INSERT OR IGNORE INTO cupola_push_intents(source_key,conversation_id,kind)
    VALUES(NEW.event_id,json_extract(NEW.payload_json,'$.conversationId'),
      CASE WHEN json_extract(NEW.payload_json,'$.event.data.state')='completed' THEN 'completed' ELSE 'attention' END);
  END`,
  // What arrives while the phone is in front, for the conversation it has open, was seen on screen.
  `CREATE TRIGGER cupola_push_foreground_intent AFTER INSERT ON cupola_push_intents BEGIN
    INSERT OR IGNORE INTO cupola_push_suppressed(intent_id,device_id)
    SELECT NEW.id,device_id FROM cupola_push_presence
    WHERE foreground_until_ms>unixepoch('subsec')*1000
      AND (conversation_id IS NULL OR (NEW.conversation_id!='' AND conversation_id=NEW.conversation_id));
  END`,
]);
