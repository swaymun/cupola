/**
 * The settings half of the upgrade: the owner's "keep working" choices from the Rust host's
 * `project_settings` row (crates/wonder-store migrations 0119 and 0120) into T3's own server
 * settings, which the phone reads and writes with `server.updateSettings`.
 *
 * | Rust column | T3 key |
 * | --- | --- |
 * | `resume_after_limit` (0/1) | `autoResumeLimitedThreads` |
 * | `continue_after_restart` (0/1) | `continueThreadsAfterServerUpdate` |
 * | `auto_archive_days` (0..90, 0 = off) | `sidebarAutoSettleAfterDays` (1..90, or `null` for off) |
 * | `auto_archive_on_merge` (0/1) | `sidebarAutoSettleOnMerge` |
 *
 * `include_worktrees` has no T3 key and stays in `cupola_project_settings` (tables.ts). A column the
 * old store does not have (a store from before 0120) is left out, so T3's default stays.
 *
 * The runner applies it once (runner.ts, half `t3-settings`): after it is recorded, a later start
 * never writes these keys again, so a change the owner makes in T3 afterwards stays.
 */
import {
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  type ServerSettingsPatch,
} from "@t3tools/contracts";

import type { OldStore } from "./tables.ts";

/** The Rust table the choices are read from. */
export const OLD_SETTINGS_TABLE = "project_settings";

/** The old row's columns this half reads; each may be missing in an older store. */
export interface OldKeepWorking {
  readonly resume_after_limit?: number | bigint | null | undefined;
  readonly continue_after_restart?: number | bigint | null | undefined;
  readonly auto_archive_days?: number | bigint | null | undefined;
  readonly auto_archive_on_merge?: number | bigint | null | undefined;
}

const isSet = (value: number | bigint | null | undefined): value is number | bigint =>
  value !== undefined && value !== null;

/** Days as T3 holds them: 0 (off) is `null`; anything else is kept within T3's 1..90. */
const settleDays = (days: number | bigint): number | null => {
  const value = Number(days);
  if (!Number.isFinite(value) || value < MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS) return null;
  return Math.min(MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS, Math.round(value));
};

/** The old row as a T3 settings patch: only the keys whose column the row has. Pure. */
export const keepWorkingPatch = (row: OldKeepWorking): ServerSettingsPatch => ({
  ...(isSet(row.resume_after_limit) ? { autoResumeLimitedThreads: Number(row.resume_after_limit) !== 0 } : {}),
  ...(isSet(row.continue_after_restart)
    ? { continueThreadsAfterServerUpdate: Number(row.continue_after_restart) !== 0 }
    : {}),
  ...(isSet(row.auto_archive_days) ? { sidebarAutoSettleAfterDays: settleDays(row.auto_archive_days) } : {}),
  ...(isSet(row.auto_archive_on_merge) ? { sidebarAutoSettleOnMerge: Number(row.auto_archive_on_merge) !== 0 } : {}),
});

/**
 * The patch for the old store's row, or `undefined` when there is nothing to copy: no
 * `project_settings` table, no row, or none of the four columns.
 */
export const oldKeepWorkingPatch = (old: OldStore): ServerSettingsPatch | undefined => {
  if (!old.tables.has(OLD_SETTINGS_TABLE)) return undefined;
  const row = old.rows(OLD_SETTINGS_TABLE)[0];
  if (row === undefined) return undefined;
  const pick = (column: keyof OldKeepWorking) => {
    const value = row[column];
    return typeof value === "number" || typeof value === "bigint" ? value : undefined;
  };
  const patch = keepWorkingPatch({
    resume_after_limit: pick("resume_after_limit"),
    continue_after_restart: pick("continue_after_restart"),
    auto_archive_days: pick("auto_archive_days"),
    auto_archive_on_merge: pick("auto_archive_on_merge"),
  });
  return Object.keys(patch).length === 0 ? undefined : patch;
};
