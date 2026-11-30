/**
 * The two host calls behind Cupola's upgrade screens, over the sealed channel's `http.request`
 * (as the Computer panel's are), and what they mean to a person:
 *
 * - **Moving your chats.** On its first start the new host moves the previous host's chats by itself
 *   (clients/t3/cupola/migrate, plans/desktop-client/CUTOVER.md section 1). `GET /api/v1/upgrade`
 *   says how far it is.
 * - **Import chats from T3 Code** (Settings → Threads). `GET /api/v1/t3-code/import` says whether
 *   this computer has T3 Code chats to import and how the last import went; `POST` starts one. The
 *   host reads `~/.t3`, brings chats it does not have and the new messages of chats it brought
 *   before, and can run again safely.
 *
 * The host's answers (`UPGRADE_PATH`, `T3_IMPORT_PATH`; CONTROL.md, "Upgrade and import"):
 *
 *     GET  /api/v1/upgrade          { state: "none" | "running" | "done" | "failed", done, total, reason? }
 *     GET  /api/v1/t3-code/import   { state: "unavailable" | "ready" | "running" | "done" | "failed",
 *                                     newChats?, updatedChats?, done?, total?, imported?, updated?,
 *                                     skipped?, reason? }
 *     POST /api/v1/t3-code/import   the same shape, once the import has started (202) or finished (200)
 *
 * A host that does not serve a path (404) has nothing to show: no banner, and the import says it is
 * not available on this computer yet. Anything else the host says is a plain sentence a person can
 * act on; nothing here is made up.
 */
import type { T3ImportStatus, UpgradeStatus } from "../control.ts";

export const UPGRADE_PATH = "/api/v1/upgrade";
export const T3_IMPORT_PATH = "/api/v1/t3-code/import";

export const IMPORT_NOT_SERVED =
  "Importing from T3 Code is not available on this computer yet. Update Cupola on the computer, then try again.";
export const IMPORT_NOT_ANSWERING = "The computer did not answer. Try again in a moment.";
const IMPORT_FAILED = "The import stopped before it finished. Try again; chats already imported are skipped.";
const MOVE_FAILED = "Cupola could not move every chat. It tries again the next time it starts.";

/** What `HostConnection.request` answers, as far as these calls read it. */
export interface HostAnswer {
  readonly status: number;
  readonly json: unknown;
}

export type HostRequest = (method: string, path: string, body?: unknown) => Promise<HostAnswer>;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const sentence = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Reads the host's upgrade answer. A host without the route, or an answer that makes no sense, shows nothing. */
export function upgradeFrom(answer: HostAnswer): UpgradeStatus {
  const body = record(answer.json);
  if (answer.status !== 200 || body === undefined) return { state: "none" };
  switch (body.state) {
    case "running": {
      const done = count(body.done);
      const total = count(body.total);
      if (done === undefined || total === undefined || total === 0) return { state: "running" };
      return { state: "running", done: Math.min(done, total), total };
    }
    case "failed":
      return { state: "failed", reason: sentence(body.reason) ?? MOVE_FAILED };
    case "done":
      return { state: "done" };
    default:
      return { state: "none" };
  }
}

/** Reads the host's import answer. */
export function t3ImportFrom(answer: HostAnswer): T3ImportStatus {
  if (answer.status === 404) return { state: "unavailable", reason: IMPORT_NOT_SERVED };
  const body = record(answer.json);
  if (answer.status < 200 || answer.status >= 300 || body === undefined) {
    // A refusal's body is the host's own sentence.
    return { state: "failed", reason: sentence(answer.json) ?? sentence(body?.reason) ?? IMPORT_NOT_ANSWERING };
  }
  const tally = {
    ...(count(body.imported) === undefined ? {} : { imported: count(body.imported)! }),
    ...(count(body.skipped) === undefined ? {} : { skipped: count(body.skipped)! }),
  };
  switch (body.state) {
    case "unavailable":
      return { state: "unavailable", reason: sentence(body.reason) ?? "This computer has no T3 Code chats to import." };
    case "ready": {
      const fresh = count(body.newChats);
      const updated = count(body.updatedChats);
      return {
        state: "ready",
        ...(fresh === undefined || fresh === 0 ? {} : { newChats: fresh }),
        ...(updated === undefined || updated === 0 ? {} : { updatedChats: updated }),
      };
    }
    case "running": {
      const done = count(body.done);
      const total = count(body.total);
      return done === undefined || total === undefined || total === 0
        ? { state: "running" }
        : { state: "running", done: Math.min(done, total), total };
    }
    case "done":
      return {
        state: "done",
        imported: tally.imported ?? 0,
        ...((count(body.updated) ?? 0) === 0 ? {} : { updated: count(body.updated)! }),
        skipped: tally.skipped ?? 0,
      };
    case "failed":
      return { state: "failed", reason: sentence(body.reason) ?? IMPORT_FAILED, ...tally };
    default:
      return { state: "failed", reason: IMPORT_NOT_ANSWERING };
  }
}

export async function readUpgrade(request: HostRequest): Promise<UpgradeStatus> {
  return upgradeFrom(await request("GET", UPGRADE_PATH));
}

export async function readT3Import(request: HostRequest): Promise<T3ImportStatus> {
  return t3ImportFrom(await request("GET", T3_IMPORT_PATH));
}

export async function startT3Import(request: HostRequest): Promise<T3ImportStatus> {
  return t3ImportFrom(await request("POST", T3_IMPORT_PATH, {}));
}
