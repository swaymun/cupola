/**
 * Install update's message and answers (Settings → About → Install update). Pages send
 * `{ t: "cupola.update.install" }`; main.ts answers it through `serveControl`'s `extra` hook
 * (worker/host/updateInstall.ts), so the shared control interface (worker/control.ts) stays as it is.
 *
 * `cupola.update.status` answers `CupolaUpdate` (worker/control.ts); a computer from W18-UI-UPDATE on adds
 * `canInstall`, `notes` and `install` (worker/host/update.ts `cupolaUpdateFrom`), typed here as
 * `CupolaUpdateDetails`. Types only: pages import this file without the worker's code.
 */
import type { CupolaUpdate } from "../worker/control.ts";

export const UPDATE_INSTALL_MESSAGE = "cupola.update.install";

/** Where an update the computer runs is (host-update install.ts `UpdateStep`). */
export type UpdateStep = "starting" | "checking" | "downloading" | "verifying" | "restarting" | "done" | "upToDate" | "failed";

/** The last update a device started on the computer, while it runs and for a while after it ended. */
export interface CupolaUpdateInstall {
  readonly step: UpdateStep;
  readonly from: string;
  readonly to?: string;
  /** Why it failed, in the computer's words. */
  readonly reason?: string;
  /** The release before runs again. */
  readonly rolledBack?: boolean;
}

export type CupolaUpdateInstallResult = { readonly ok: true; readonly install: CupolaUpdateInstall } | { readonly ok: false; readonly reason: string };

/** `CupolaUpdate` with what a computer that installs updates itself also says. */
export type CupolaUpdateDetails =
  | Exclude<CupolaUpdate, { state: "current" } | { state: "available" }>
  | (Extract<CupolaUpdate, { state: "current" }> & { readonly install?: CupolaUpdateInstall })
  | (Extract<CupolaUpdate, { state: "available" }> & {
      /** The computer installs it itself (Install update); false: only `command` there. */
      readonly canInstall?: boolean;
      /** Where to read what changed in `latestVersion`. */
      readonly notes?: string;
      readonly install?: CupolaUpdateInstall;
    });
