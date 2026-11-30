/**
 * Screen Recording and Accessibility on the paired computer, for Settings → Connections → Screen
 * sharing (app/screenSharingSection.tsx), over the sealed channel's `http.request` to the host's
 * device routes (clients/t3/cupola/modules/computer-screens/src/screens.ts `permissionsStatus`,
 * `openPermission`; the host code `cupola permissions status|grant` runs too):
 *
 *     GET  /api/v1/computer/permissions
 *       { applies: true, checkedFor, screenRecording, accessibility }      the helper's answer
 *       { applies: true, checkedFor: null, …: null, reason }               it could not say
 *       { applies: false, reason }                                        not a Mac
 *     POST /api/v1/computer/permissions/{screenRecording|accessibility}/open
 *       { applies: true, …, opened: [url] }, or a refusal in the host's words
 *
 * A computer that does not serve the path (an older Cupola) says it cannot show them.
 */
import type { ComputerPermission, ComputerPermissions, PermissionOpenResult } from "../control.ts";
import type { HostAnswer, HostRequest } from "./upgrade.ts";

export const PERMISSIONS_PATH = "/api/v1/computer/permissions";

export const PERMISSIONS_UNREAD = "Cupola on the computer didn't say. Try again in a moment.";
export const PERMISSIONS_UNSERVED = "Cupola on the computer is too old to show these. Update it, then try again.";
export const OPEN_FAILED = "System Settings didn't open on the computer. Try again.";

const sentence = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 400) : undefined);
const grant = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Reads the computer's answer to `GET /api/v1/computer/permissions`. */
export function permissionsFrom(answer: HostAnswer): ComputerPermissions {
  if (answer.status === 404) return { ok: false, reason: PERMISSIONS_UNSERVED };
  const body = record(answer.json);
  if (answer.status !== 200 || body === undefined) return { ok: false, reason: sentence(answer.json) ?? PERMISSIONS_UNREAD };
  if (body.applies === false) return { ok: true, applies: false };
  if (body.applies !== true) return { ok: false, reason: PERMISSIONS_UNREAD };
  const reason = sentence(body.reason);
  return {
    ok: true,
    applies: true,
    checkedFor: sentence(body.checkedFor) ?? null,
    screenRecording: grant(body.screenRecording),
    accessibility: grant(body.accessibility),
    ...(reason === undefined ? {} : { reason }),
  };
}

export async function readComputerPermissions(request: HostRequest): Promise<ComputerPermissions> {
  return permissionsFrom(await request("GET", PERMISSIONS_PATH));
}

/** Reads the computer's answer to opening one pane. */
export function openedFrom(answer: HostAnswer): PermissionOpenResult {
  const body = record(answer.json);
  if (answer.status === 200 && body !== undefined && Array.isArray(body.opened) && body.opened.length > 0) return { ok: true };
  if (answer.status === 404 && typeof answer.json !== "string") return { ok: false, reason: PERMISSIONS_UNSERVED };
  return { ok: false, reason: sentence(answer.json) ?? OPEN_FAILED };
}

export async function openComputerPermission(request: HostRequest, permission: ComputerPermission): Promise<PermissionOpenResult> {
  return openedFrom(await request("POST", `${PERMISSIONS_PATH}/${permission}/open`));
}
