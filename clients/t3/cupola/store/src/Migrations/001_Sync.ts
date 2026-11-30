/**
 * sync_state, sync_journal, events (the host-only event ledger) and the replay retention ledger:
 * the final shape after wonder-store migrations 0001, 0035 and 0036.
 *
 * Left behind with the chat tables: the journal triggers on messages, conversations, approvals and
 * Projects (0035 onward), and `deleted_chat_blocks_events` / `deleted_chat_blocks_journal` (0149),
 * which read `deleted_project_chats`.
 *
 * Elsewhere: the device journal triggers are in 002_Devices and `push_event` (AFTER INSERT ON
 * events, writing `push_intents`) is in 003_Push.
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_sync_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    host_epoch TEXT NOT NULL,
    start_sequence INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL
  )`,
  `CREATE TABLE cupola_sync_journal (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    host_epoch TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    conversation_id TEXT,
    resource TEXT,
    change_kind TEXT,
    payload_json TEXT
  )`,
  `CREATE INDEX cupola_journal_epoch_sequence ON cupola_sync_journal(host_epoch, sequence)`,
  `CREATE TABLE cupola_events (
    event_id TEXT PRIMARY KEY NOT NULL,
    host_epoch TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    occurred_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    UNIQUE (host_epoch, sequence)
  )`,
  `CREATE INDEX cupola_events_conversation_sequence ON cupola_events(json_extract(payload_json, '$.conversationId'), sequence)`,
  `CREATE TABLE cupola_replay_retention (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    retained_at INTEGER NOT NULL,
    payload_bytes INTEGER NOT NULL,
    UNIQUE(source, source_id)
  )`,
  `CREATE INDEX cupola_replay_retention_age ON cupola_replay_retention(retained_at, id)`,
  `CREATE TABLE cupola_replay_usage(singleton INTEGER PRIMARY KEY CHECK(singleton=1), event_count INTEGER NOT NULL, payload_bytes INTEGER NOT NULL)`,
  `INSERT INTO cupola_replay_usage VALUES(1,0,0)`,
  `CREATE TRIGGER cupola_sync_journal_committed_head AFTER INSERT ON cupola_sync_journal BEGIN
    UPDATE cupola_sync_state SET last_sequence = NEW.sequence WHERE singleton = 1;
  END`,
  `CREATE TRIGGER cupola_replay_events_insert AFTER INSERT ON cupola_events BEGIN
    INSERT INTO cupola_replay_retention(source,source_id,retained_at,payload_bytes) VALUES('events',NEW.event_id,unixepoch(),length(CAST(NEW.payload_json AS BLOB)));
  END`,
  `CREATE TRIGGER cupola_replay_events_update AFTER UPDATE OF payload_json ON cupola_events BEGIN
    UPDATE cupola_replay_retention SET payload_bytes=length(CAST(NEW.payload_json AS BLOB)) WHERE source='events' AND source_id=CAST(NEW.event_id AS TEXT);
  END`,
  `CREATE TRIGGER cupola_replay_events_delete AFTER DELETE ON cupola_events BEGIN
    DELETE FROM cupola_replay_retention WHERE source='events' AND source_id=CAST(OLD.event_id AS TEXT);
  END`,
  `CREATE TRIGGER cupola_replay_journal_insert AFTER INSERT ON cupola_sync_journal BEGIN
    INSERT INTO cupola_replay_retention(source,source_id,retained_at,payload_bytes) VALUES('journal',NEW.sequence,unixepoch(),COALESCE(length(CAST(NEW.payload_json AS BLOB)), 512 + length(COALESCE(NEW.conversation_id,'')) + length(COALESCE(NEW.resource,'')) + length(COALESCE(NEW.change_kind,''))));
  END`,
  `CREATE TRIGGER cupola_replay_journal_update AFTER UPDATE OF payload_json ON cupola_sync_journal BEGIN
    UPDATE cupola_replay_retention SET payload_bytes=COALESCE(length(CAST(NEW.payload_json AS BLOB)), 512 + length(COALESCE(NEW.conversation_id,'')) + length(COALESCE(NEW.resource,'')) + length(COALESCE(NEW.change_kind,''))) WHERE source='journal' AND source_id=CAST(NEW.sequence AS TEXT);
  END`,
  `CREATE TRIGGER cupola_replay_journal_delete AFTER DELETE ON cupola_sync_journal BEGIN
    DELETE FROM cupola_replay_retention WHERE source='journal' AND source_id=CAST(OLD.sequence AS TEXT);
  END`,
  `CREATE TRIGGER cupola_replay_usage_insert AFTER INSERT ON cupola_replay_retention BEGIN
    UPDATE cupola_replay_usage SET event_count=event_count+1, payload_bytes=payload_bytes+NEW.payload_bytes WHERE singleton=1;
  END`,
  `CREATE TRIGGER cupola_replay_usage_update AFTER UPDATE OF payload_bytes ON cupola_replay_retention BEGIN
    UPDATE cupola_replay_usage SET payload_bytes=payload_bytes+NEW.payload_bytes-OLD.payload_bytes WHERE singleton=1;
  END`,
  `CREATE TRIGGER cupola_replay_usage_delete AFTER DELETE ON cupola_replay_retention BEGIN
    UPDATE cupola_replay_usage SET event_count=event_count-1, payload_bytes=payload_bytes-OLD.payload_bytes WHERE singleton=1;
    DELETE FROM cupola_events WHERE OLD.source='events' AND event_id=OLD.source_id;
    DELETE FROM cupola_sync_journal WHERE OLD.source='journal' AND sequence=CAST(OLD.source_id AS INTEGER);
  END`,
]);
