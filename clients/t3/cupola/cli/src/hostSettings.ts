// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; a change's time is wall-clock.
// @effect-diagnostics nodeBuiltinImport:off -- the change record is a file in the host's own folder.
/**
 * `cupola __host-settings` (internal): what Cupola for Chrome's Settings reads and saves through
 * the host's `GET`/`PUT /api/v1/host/settings` (modules/host-status `settings.ts`). The host runs
 * this command, so Settings goes through the same `setup` as `cupola setup`, never a copy:
 *
 * - `__host-settings` prints the saved settings and how they stand now (`HostSettings`, one JSON line).
 * - `__host-settings apply ID [setup flags]` runs `setup` with those flags (parsed by main.ts as
 *   `cupola setup` parses them) and records how it went in `<data>/headless/settings-change.json`
 *   (`SettingsChange`), first as `applying`. The host starts it detached, since a change can restart
 *   the host that started it; Settings reads the record back once the host answers again.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { lanStatus, type LanOutput, setup, type SetupArgs } from "./commands.ts";
import { CliError, type Config, type Env, httpsPort, listenAddr, loadConfig, type Paths, writePrivate } from "./paths.ts";
import { type ServiceOutput, serviceState } from "./service.ts";

export const HOST_SETTINGS = "__host-settings";

/** How the last change from Settings went; `applying` until `setup` returned. */
export interface SettingsChange {
  readonly id: string;
  readonly state: "applying" | "done" | "failed";
  readonly startedAt: string;
  readonly finishedAt: string | null;
  /** The plain-words reason a change failed (`setup`'s refusal), else null. */
  readonly message: string | null;
  /** True when the host was restarted to read the change. */
  readonly restarted: boolean;
}

/** What Settings shows: each `cupola setup` setting as saved, and how the ones that run stand now. */
export interface HostSettings {
  readonly name: string | null;
  readonly tunnel: "tailscale" | "none";
  readonly origin: string | null;
  readonly httpsPort: number;
  readonly listenAddr: string;
  readonly computer: boolean;
  readonly lan: Pick<LanOutput, "enabled" | "port" | "state" | "origins" | "detail">;
  readonly autostart: ServiceOutput;
  readonly lastChange: SettingsChange | null;
}

export const changePath = (paths: Paths): string => NodePath.join(paths.state, "settings-change.json");

/** The last change's record, or null when there is none (or it cannot be read). */
export function readChange(paths: Paths): SettingsChange | null {
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(changePath(paths), "utf8")) as SettingsChange;
    return typeof parsed.id === "string" && typeof parsed.state === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export async function readHostSettings(paths: Paths, env: Env): Promise<HostSettings> {
  const config: Config = loadConfig(paths);
  const [lan, autostart] = await Promise.all([lanStatus(paths), serviceState(paths, env)]);
  return {
    name: typeof config["hostName"] === "string" ? config["hostName"] : null,
    tunnel: config["tunnel"] === "none" ? "none" : "tailscale",
    origin: typeof config["origin"] === "string" ? config["origin"] : null,
    httpsPort: httpsPort(config),
    listenAddr: listenAddr(config),
    computer: config["computer"] === true,
    lan: { enabled: lan.enabled, port: lan.port, state: lan.state, origins: lan.origins, detail: lan.detail },
    autostart,
    lastChange: readChange(paths),
  };
}

/** A change's id is the host's: short, and safe as a file's content and a log word. */
const ID = /^[A-Za-z0-9-]{1,64}$/;

/** Runs `setup` for Settings and records how it went; the record is the answer. */
export async function applyHostSettings(paths: Paths, env: Env, id: string, args: SetupArgs): Promise<SettingsChange> {
  if (!ID.test(id)) throw new CliError("A settings change needs an id of letters, digits and dashes.", 2);
  const startedAt = new Date().toISOString();
  const write = (change: SettingsChange): SettingsChange => {
    writePrivate(changePath(paths), JSON.stringify(change));
    return change;
  };
  write({ id, state: "applying", startedAt, finishedAt: null, message: null, restarted: false });
  try {
    const done = await setup(paths, env, args);
    const failed = done.cloudflared?.state === "failed" ? done.cloudflared.detail ?? "cloudflared could not be set up." : null;
    return write({
      id,
      state: failed === null ? "done" : "failed",
      startedAt,
      finishedAt: new Date().toISOString(),
      message: failed,
      restarted: done.restarted,
    });
  } catch (error) {
    return write({
      id,
      state: "failed",
      startedAt,
      finishedAt: new Date().toISOString(),
      message: error instanceof Error ? error.message : String(error),
      restarted: false,
    });
  }
}
