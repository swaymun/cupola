/**
 * Screen Recording and Accessibility on a Mac: `cupola permissions status|grant` and the two
 * computer checks of `cupola status --check` (crates/wonderd/src/headless/macos.rs
 * `permission_status`, `grant_permissions`, `permission_checks`, retired with the Rust host).
 *
 * Reading the grants and opening System Settings is the host's own code
 * (`@cupola/module-computer-screens/permissions`), which Settings → Connections → Screen sharing in
 * Cupola for Chrome calls through the host's routes too; this file runs it here and now
 * (`runSync`), says it in the CLI's words and turns its failures into `CliError`s.
 */
import * as Permissions from "@cupola/module-computer-screens/permissions";

import type { Check } from "./commands.ts";
import type { MacApp } from "./macApp.ts";
import { CliError, type Env } from "./paths.ts";

export { PANES, PERMISSIONS, chosenHelper, type GrantReport, type Grants, type PermissionsReport } from "@cupola/module-computer-screens/permissions";
type GrantReport = Permissions.GrantReport;
type PermissionsReport = Permissions.PermissionsReport;

const GRANT_FIX = "Run `cupola permissions grant`, then turn on Cupola in System Settings → Privacy & Security";
const STALE = "(if Cupola is already on there, remove it with − and run the grant again)";

/** Runs the host's steps here; a failure the host names is a `CliError` with its code. */
function run<T>(steps: Permissions.Steps<T>): T {
  try {
    return Permissions.runSync(steps);
  } catch (error) {
    if (error instanceof Permissions.PermissionsError) {
      throw new CliError(error.message, 1, error.code === undefined ? {} : { code: error.code });
    }
    throw error;
  }
}

/**
 * Whom macOS answered for when the helper ran here: Cupola.app itself when this command descends
 * from it, else the program this command was started from (`Permissions.startedFrom`).
 */
export function startedFrom(outermost: string | undefined = run(Permissions.outermostProgram())): string {
  return run(Permissions.startedFrom(outermost));
}

/** Where the grants are asked: through Cupola.app when this command is inside it, else the helper here. */
export function readPermissions(env: Env, app: MacApp | undefined, request = false): PermissionsReport {
  return run(Permissions.readPermissions(env, app, { request }));
}

/** `__computer-permissions [--request]` inside Cupola.app (started by `open`): the helper's answer, as JSON. */
export function permissionsInsideApp(env: Env, app: MacApp | undefined, request: boolean): string {
  const program = Permissions.helperProgram({ ...env, WONDER_COMPUTER_USE_BIN: "" }, app);
  if (program === undefined) throw new CliError("This Cupola has no computer helper.");
  return JSON.stringify(run(Permissions.askHelper(program, request, env)));
}

/** Shows macOS's prompts for Cupola, then opens the pane of each grant still missing. */
export function grantPermissions(env: Env, app: MacApp | undefined, open?: (url: string) => void): GrantReport {
  const opener =
    open === undefined
      ? undefined
      : // eslint-disable-next-line require-yield -- a test's opener runs nothing.
        function* (url: string): Permissions.Steps<void> {
          open(url);
        };
  return run(Permissions.grantPermissions(env, app, "missing", {}, opener));
}

const okCheck = (id: string, summary: string): Check => ({ id, status: "ok", summary, fix: null, fixCommand: null });

/** `cupola status --check` with computer sharing on: one check a grant, each failing with its fix. */
export function permissionChecks(report: PermissionsReport): Array<Check> {
  const one = (id: string, granted: boolean, name: string, use: string): Check =>
    granted
      ? okCheck(id, `${name} is allowed for ${report.checkedFor}`)
      : {
          id,
          status: "failed",
          summary: `${name} is not allowed for ${report.checkedFor}: ${use}`,
          fix: `${GRANT_FIX} → ${name} ${STALE}.`,
          fixCommand: "cupola permissions grant",
        };
  return [
    one("computer-screen-recording", report.screenRecording, "Screen Recording", "devices cannot view this computer"),
    one("computer-accessibility", report.accessibility, "Accessibility", "devices can view this computer but not control it"),
  ];
}

/** The computer checks of `cupola status --check`: none unless computer sharing is on, on a Mac. */
export function computerChecks(computer: boolean, env: Env, app: MacApp | undefined, platform: NodeJS.Platform = process.platform): Array<Check> {
  if (platform !== "darwin" || !computer) return [];
  try {
    return permissionChecks(readPermissions(env, app));
  } catch (error) {
    return [
      {
        id: "computer-helper",
        status: "failed",
        summary: error instanceof Error ? error.message : String(error),
        fix: "Install Cupola.app again, then run `cupola permissions status`.",
        fixCommand: null,
      },
    ];
  }
}

/** `cupola permissions status|grant` in words. */
export function permissionsText(report: PermissionsReport | GrantReport): Array<string> {
  const word = (granted: boolean): string => (granted ? "allowed" : "not allowed");
  const lines = [
    `Checked for:       ${report.checkedFor}`,
    `Screen Recording:  ${word(report.screenRecording)}${report.screenRecording ? "" : " (devices cannot view this computer)"}`,
    `Accessibility:     ${word(report.accessibility)}${report.accessibility ? "" : " (devices cannot control this computer)"}`,
  ];
  const opened = "opened" in report ? report.opened : undefined;
  if (report.screenRecording && report.accessibility) return lines;
  if (opened !== undefined && opened.length > 0) {
    lines.push("System Settings is open: turn on Cupola in each list, then run `cupola permissions status`.");
  } else {
    lines.push("Run `cupola permissions grant`, then turn on Cupola in System Settings → Privacy & Security.");
  }
  lines.push(`If Cupola is already on there, that entry is an earlier copy of Cupola: remove it with − and run \`cupola permissions grant\` again.`);
  return lines;
}
