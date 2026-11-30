/**
 * The host-wide settings tables, in their final shape after wonder-store migrations 0092, 0105,
 * 0109, 0111, 0114-0117, 0119, 0120, 0122, 0125, 0143, 0152, 0154 and 0156.
 *
 * Left out: the `visibility_project_settings_insert` / `_update` / `_delete` triggers on
 * project_settings. They bump `project_visibility_revision`, a Project table that is not ported.
 *
 * Kept from the Rust migrations' data: 0119 and 0120 leave one project_settings row on every host,
 * with `auto_archive_since` set to the time of the upgrade, so the auto-archive clock starts when
 * the host is created. The same row is inserted here.
 */
import { statements } from "./statements.ts";

export default statements([
  // What Cupola adds to its own sessions of one provider. A missing row means every default.
  `CREATE TABLE cupola_agent_family_settings (
    agent_family TEXT PRIMARY KEY NOT NULL CHECK (agent_family IN ('codex','claude','opencode','cursor','t3agent')),
    thread_tools INTEGER NOT NULL DEFAULT 1 CHECK (thread_tools IN (0,1)),
    chat_detail TEXT NOT NULL DEFAULT 'everything' CHECK (chat_detail IN ('everything','conversation','thinking')),
    instruction_enabled INTEGER NOT NULL DEFAULT 0 CHECK (instruction_enabled IN (0,1)),
    instruction TEXT NOT NULL DEFAULT '' CHECK (length(instruction) <= 4000),
    updated_at TEXT NOT NULL
  )`,
  // The owner's default model, effort and speed per harness. A missing row: the host's own rule.
  `CREATE TABLE cupola_agent_default_preferences (
    agent_family TEXT PRIMARY KEY NOT NULL,
    model TEXT,
    effort TEXT,
    service_tier TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE cupola_new_chat_defaults (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    starts_in_t3_code INTEGER NOT NULL DEFAULT 0 CHECK (starts_in_t3_code IN (0, 1))
  )`,
  // Models the owner chose not to offer for a harness; a missing row means offered.
  `CREATE TABLE cupola_hidden_models (
    agent_family TEXT NOT NULL,
    model_id TEXT NOT NULL,
    PRIMARY KEY (agent_family, model_id)
  )`,
  // Per-harness runtime settings as JSON; secret values never live here, only their names.
  `CREATE TABLE cupola_provider_runtime_config (
    agent_family TEXT PRIMARY KEY,
    config TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE cupola_wonder_skill_settings (
    skill TEXT PRIMARY KEY NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled = 1),
    updated_at TEXT NOT NULL
  )`,
  // Per-provider switches; a missing row is off. 'desktop_computer_use' is retired (0117) but is
  // still a legal value in the final Rust schema, so it is here.
  `CREATE TABLE cupola_provider_settings (
    agent_family TEXT NOT NULL CHECK (agent_family IN ('codex','claude','opencode','cursor','t3agent')),
    setting TEXT NOT NULL CHECK (setting IN ('file_checkpointing','desktop_computer_use','claude_app_sync')),
    enabled INTEGER NOT NULL CHECK (enabled = 1),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (agent_family, setting),
    CHECK (setting <> 'claude_app_sync' OR agent_family = 'claude')
  )`,
  // History: the retired computer-wide Cua Driver switch, no longer read or written (2026-11-17).
  `CREATE TABLE cupola_computer_use_settings (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    cua_driver_enabled INTEGER NOT NULL CHECK (cua_driver_enabled IN (0,1)),
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE cupola_project_settings (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    include_worktrees INTEGER NOT NULL CHECK (include_worktrees IN (0, 1)),
    auto_archive_days INTEGER NOT NULL DEFAULT 3 CHECK (auto_archive_days BETWEEN 0 AND 90),
    auto_archive_on_merge INTEGER NOT NULL DEFAULT 1 CHECK (auto_archive_on_merge IN (0, 1)),
    auto_archive_since TEXT,
    resume_after_limit INTEGER NOT NULL DEFAULT 1 CHECK (resume_after_limit IN (0, 1)),
    continue_after_restart INTEGER NOT NULL DEFAULT 1 CHECK (continue_after_restart IN (0, 1))
  )`,
  `INSERT INTO cupola_project_settings(id, include_worktrees, auto_archive_since)
   VALUES (1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
]);
