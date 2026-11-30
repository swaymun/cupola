/**
 * Voice limits, panels with their reported usage, text transcripts and the owner's dictionary:
 * the final shape after wonder-store migrations 0127 (voice_sessions) and 0148 (voice_words).
 *
 * Nothing is left out. Rows are removed explicitly by the store: these tables have no foreign
 * keys in Rust either. `thread_id` is plain text naming a chat; nothing here reads a chat table.
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_voice_settings (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    session_limit_minutes INTEGER NOT NULL CHECK (session_limit_minutes BETWEEN 1 AND 55),
    daily_minutes INTEGER CHECK (daily_minutes IS NULL OR daily_minutes BETWEEN 1 AND 1440),
    daily_cents INTEGER CHECK (daily_cents IS NULL OR daily_cents BETWEEN 1 AND 100000),
    keep_transcripts INTEGER NOT NULL CHECK (keep_transcripts IN (0, 1)),
    updated_at TEXT NOT NULL
  )`,
  // ends_at_ms is fixed when the panel opens: reconnecting does not extend a session.
  `CREATE TABLE cupola_voice_panels (
    id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL,
    opened_at_ms INTEGER NOT NULL,
    ends_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    mints INTEGER NOT NULL CHECK (mints >= 0),
    connected_seconds INTEGER NOT NULL DEFAULT 0 CHECK (connected_seconds >= 0)
  )`,
  `CREATE INDEX cupola_voice_panels_opened ON cupola_voice_panels(opened_at_ms)`,
  // One row per OpenAI usage event, so a repeated or late report counts once.
  `CREATE TABLE cupola_voice_usage_events (
    panel_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('response', 'transcription')),
    event_id TEXT NOT NULL,
    cost_microdollars INTEGER NOT NULL CHECK (cost_microdollars >= 0),
    PRIMARY KEY (panel_id, source, event_id)
  )`,
  `CREATE TABLE cupola_voice_transcript_entries (
    panel_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    speaker TEXT NOT NULL CHECK (speaker IN ('owner', 'voice')),
    text TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (panel_id, item_id)
  )`,
  // The threads a voice session acted on (sent to, started, stopped, answered).
  `CREATE TABLE cupola_voice_transcript_threads (
    panel_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (panel_id, thread_id)
  )`,
  `CREATE INDEX cupola_voice_transcript_threads_thread ON cupola_voice_transcript_threads(thread_id)`,
  // The owner's voice dictionary: case-insensitive unique, oldest first.
  `CREATE TABLE cupola_voice_words (
    word TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
    added_at_ms INTEGER NOT NULL
  )`,
]);
