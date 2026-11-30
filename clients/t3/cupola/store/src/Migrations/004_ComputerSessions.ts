/**
 * computer_sessions, computer_control_leases: the final shape after wonder-store migrations 0063,
 * 0064, 0082, 0083 and 0153. Columns are in the order the Rust database ends up with.
 *
 * Nothing is left out: neither table has a trigger, and the only foreign key is the lease's
 * session. `conversation_id` is a label with no foreign key in Rust either (it may be
 * `wonder-host-view`, which is no conversation).
 *
 * `video_quality` keeps its original three values and `video_quality_v2` adds `medium`; the store
 * writes both and reads `COALESCE(video_quality_v2, video_quality)`, as Rust does (0083).
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_computer_sessions (
    id TEXT PRIMARY KEY,
    client_request_id TEXT NOT NULL,
    owner_device_id TEXT NOT NULL,
    host_installation_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    state TEXT NOT NULL,
    source_id TEXT,
    source_name TEXT,
    source_kind TEXT,
    source_width INTEGER,
    source_height INTEGER,
    source_scale REAL,
    crop_json TEXT,
    geometry_revision INTEGER NOT NULL DEFAULT 0,
    failure_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_state_at TEXT NOT NULL,
    ended_at TEXT,
    video_quality TEXT NOT NULL DEFAULT 'standard'
      CHECK(video_quality IN ('standard', 'auto', 'high')),
    video_quality_v2 TEXT
      CHECK(video_quality_v2 IS NULL OR video_quality_v2 IN ('standard', 'medium', 'auto', 'high')),
    video_max_fps INTEGER NOT NULL DEFAULT 15
      CHECK(video_max_fps BETWEEN 15 AND 120),
    UNIQUE(owner_device_id, client_request_id)
  )`,
  `CREATE INDEX cupola_computer_sessions_conversation_idx
    ON cupola_computer_sessions(conversation_id, updated_at DESC)`,
  `CREATE INDEX cupola_computer_sessions_owner_idx
    ON cupola_computer_sessions(owner_device_id, updated_at DESC)`,
  `CREATE TABLE cupola_computer_control_leases (
    id TEXT PRIMARY KEY,
    client_request_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    owner_device_id TEXT NOT NULL,
    host_installation_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    session_generation INTEGER NOT NULL,
    source_id TEXT,
    geometry_revision INTEGER NOT NULL,
    status TEXT NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0,
    acquired_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    released_at TEXT,
    UNIQUE(owner_device_id, client_request_id),
    FOREIGN KEY(session_id) REFERENCES cupola_computer_sessions(id) ON DELETE CASCADE
  )`,
  // One device controls a host at a time.
  `CREATE UNIQUE INDEX cupola_computer_control_leases_active_host_idx
    ON cupola_computer_control_leases(host_installation_id)
    WHERE status = 'active'`,
  `CREATE INDEX cupola_computer_control_leases_session_idx
    ON cupola_computer_control_leases(session_id, updated_at DESC)`,
]);
