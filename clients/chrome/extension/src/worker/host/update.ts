/**
 * Cupola's own updates, for the sidebar's update pill and Settings → About (app/cupolaUpdate.tsx):
 * the paired computer's `GET /api/v1/host/update` over the sealed channel's `http.request`
 * (clients/t3/cupola/modules/host-update/src/updateRoute.ts):
 *
 *     { version: "0.9.0", latestVersion: "0.9.1" | null, available: boolean, command: "cupola update" }
 *
 * T3's own self-update stays off in Chrome (its update tags are refused by the host's allow-list):
 * Cupola updates from its own release feed, on the computer, because an update restarts the host.
 * A computer that does not serve the path, or says something that makes no sense, shows nothing.
 *
 * An update is offered only when the feed's release is later than the computer's own version, by
 * this file's own comparison as well as the computer's `available`: a computer that names an older
 * or equal release (the owner's capture of 2026-11-20 offered 1.0.259 to a newer computer) is
 * current. A computer run from a source checkout says so (`development: true`); it is no release
 * and is offered nothing.
 *
 * A computer from W18-UI-UPDATE on also says where to read what changed (`notes`), whether it can
 * install an update itself (`canInstall`), and how the update a device started is going
 * (`progress`); `POST /api/v1/host/update/install` starts it (`installCupolaUpdate`). A computer
 * from before says none of these, so Settings shows the command to run there, as before.
 */
import type { CupolaUpdateDetails, CupolaUpdateInstall, CupolaUpdateInstallResult, UpdateStep } from "../../app/cupolaUpdateTypes.ts";
import type { HostAnswer, HostRequest } from "./upgrade.ts";

export const UPDATE_PATH = "/api/v1/host/update";
export const INSTALL_PATH = "/api/v1/host/update/install";

/** What `cupola update` is called when the computer does not name its command. */
const DEFAULT_COMMAND = "cupola update";

const version = (value: unknown): string | undefined =>
  typeof value === "string" && /^[0-9][A-Za-z0-9.+-]{0,63}$/.test(value) ? value : undefined;

/** The host's own order (clients/t3/cupola/modules/host-update/src/release.ts `versionKey`). */
function versionKey(text: string): { readonly numbers: ReadonlyArray<number>; readonly pre: string } {
  const core = text.split("+")[0] ?? text;
  const dash = core.indexOf("-");
  const numbers = (dash < 0 ? core : core.slice(0, dash)).split(".").map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : 0));
  return { numbers, pre: dash < 0 ? "" : core.slice(dash + 1) };
}

/** True when `candidate` is a later release than `current`: `1.2.10` after `1.2.9`, a release after its pre-releases. */
export function newerVersion(candidate: string, current: string): boolean {
  const a = versionKey(candidate);
  const b = versionKey(current);
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    const x = a.numbers[index];
    const y = b.numbers[index];
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (x !== y) return x > y;
  }
  if ((a.pre === "") !== (b.pre === "")) return a.pre === "";
  return a.pre > b.pre;
}

const STEPS: ReadonlySet<string> = new Set<UpdateStep>(["starting", "checking", "downloading", "verifying", "restarting", "done", "upToDate", "failed"]);

const sentence = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 600) : undefined;

/** The update's progress (clients/t3/cupola/modules/host-update/src/install.ts `UpdateProgress`), or undefined. */
export function installFrom(value: unknown): CupolaUpdateInstall | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const from = version(body.from);
  if (typeof body.step !== "string" || !STEPS.has(body.step) || from === undefined) return undefined;
  const to = version(body.to);
  const reason = sentence(body.reason);
  return {
    step: body.step as UpdateStep,
    from,
    ...(to === undefined ? {} : { to }),
    ...(reason === undefined ? {} : { reason }),
    ...(body.rolledBack === true ? { rolledBack: true } : {}),
  };
}

/** Release notes open in a tab: only an HTTPS address (or loopback HTTP, a test's own feed). */
function notesFrom(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    const loopback = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    return url.protocol === "https:" || loopback ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the computer's answer. */
export function cupolaUpdateFrom(answer: HostAnswer): CupolaUpdateDetails {
  const body = typeof answer.json === "object" && answer.json !== null && !Array.isArray(answer.json) ? (answer.json as Record<string, unknown>) : undefined;
  const current = version(body?.version);
  if (answer.status !== 200 || body === undefined || current === undefined) return { state: "unknown" };
  if (body.development === true) return { state: "development" };
  const latest = version(body.latestVersion) ?? null;
  const install = installFrom(body.progress);
  const told = install === undefined ? {} : { install };
  if (body.available === true && latest !== null && newerVersion(latest, current)) {
    const command = typeof body.command === "string" && body.command.trim() !== "" && body.command.length <= 200 ? body.command.trim() : DEFAULT_COMMAND;
    const notes = notesFrom(body.notes);
    return {
      state: "available",
      version: current,
      latestVersion: latest,
      command,
      canInstall: body.canInstall === true,
      ...(notes === undefined ? {} : { notes }),
      ...told,
    };
  }
  return { state: "current", version: current, latestVersion: latest, ...told };
}

export const INSTALL_TOO_OLD = "Cupola on the computer can't install updates from here yet. Run cupola update on the computer this once.";
export const INSTALL_REFUSED = "Cupola on the computer didn't start the update. Try again.";

/** Reads the computer's answer to Install update. */
export function installResultFrom(answer: HostAnswer): CupolaUpdateInstallResult {
  if (answer.status === 202) {
    const install = installFrom((answer.json as { progress?: unknown } | null)?.progress);
    if (install !== undefined) return { ok: true, install };
  }
  // A computer from before this route: the command, once.
  if (answer.status === 404 || answer.status === 405) return { ok: false, reason: INSTALL_TOO_OLD };
  if (answer.status === 403) return { ok: false, reason: "This browser isn't allowed to update Cupola on the computer. Pair it again under Connections → This computer." };
  return { ok: false, reason: sentence(answer.json) ?? INSTALL_REFUSED };
}

export async function installCupolaUpdate(request: HostRequest): Promise<CupolaUpdateInstallResult> {
  return installResultFrom(await request("POST", INSTALL_PATH, {}));
}

export async function readCupolaUpdate(request: HostRequest): Promise<CupolaUpdateDetails> {
  return cupolaUpdateFrom(await request("GET", UPDATE_PATH));
}
