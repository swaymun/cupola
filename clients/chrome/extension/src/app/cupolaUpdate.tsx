/**
 * Cupola's own updates in T3's app: the sidebar's update pill (updatePill.tsx, standing in for
 * upstream's `SidebarUpdatePill`) and Settings → About → "Updates"
 * (cupolaUpdateSection.tsx). Both read one status per page from the worker
 * (`cupola.update.status`, worker/host/update.ts): the computer's Cupola version, the newest
 * release its feed offers, where to read what changed, and how an update it runs is going.
 *
 * Install update (`installCupolaUpdate`, `cupola.update.install`) asks the computer to run
 * `cupola update` itself: the same updater a terminal runs, which restarts Cupola there
 * (clients/t3/cupola/modules/host-update/src/install.ts). While it runs the page asks every couple
 * of seconds; the computer goes away while it restarts, and when it comes back (`onLinkChange`) the
 * page asks again at once and shows the new version, or why the update did not finish. A computer
 * from before Install update (no `canInstall`) gets the command to run there with a Copy button, as
 * the phone does. About also has Check again (`checkCupolaUpdate`).
 */
import { CopyIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";

import { ask, onLinkChange } from "../pages/control.ts";
import { UPDATE_INSTALL_MESSAGE, type CupolaUpdateDetails as CupolaUpdate, type CupolaUpdateInstall, type CupolaUpdateInstallResult } from "./cupolaUpdateTypes.ts";

/** How often an open page asks again; the computer reads its feed at most hourly. */
const POLL_MS = 30 * 60 * 1000;
/** How often a page asks while an update runs. */
const FOLLOW_MS = 1_500;
/** An update whose computer has not come back by now says so (it keeps waiting). */
const SLOW_MS = 3 * 60 * 1000;

/**
 * This page's Install update: idle; asking the computer to start; refused (why); or following an
 * update that started (`since`), with whether the computer is away restarting.
 */
export type Installing =
  | { readonly phase: "idle" }
  | { readonly phase: "asking" }
  | { readonly phase: "refused"; readonly reason: string }
  | { readonly phase: "following"; readonly since: number; readonly away: boolean; readonly last: CupolaUpdateInstall | undefined };

interface Snapshot {
  readonly status: CupolaUpdate;
  readonly installing: Installing;
}

let snapshot: Snapshot = { status: { state: "unknown" }, installing: { phase: "idle" } };
let asking: Promise<void> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let followTimer: ReturnType<typeof setTimeout> | undefined;
let unlisten: (() => void) | undefined;
const listeners = new Set<() => void>();

function publish(next: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
}

const ended = (install: CupolaUpdateInstall | undefined): boolean =>
  install !== undefined && (install.step === "done" || install.step === "upToDate" || install.step === "failed");

const installOf = (status: CupolaUpdate): CupolaUpdateInstall | undefined =>
  status.state === "current" || status.state === "available" ? status.install : undefined;

/** After each answer: an update on its way is followed until it ends; an end stops following. */
function follow(status: CupolaUpdate) {
  const install = installOf(status);
  const { installing } = snapshot;
  if (installing.phase === "following") {
    if (ended(install)) {
      publish({ installing: { phase: "idle" } });
    } else if (status.state !== "unknown") {
      // The computer answered: it is here, and says where the update is.
      publish({ installing: { ...installing, away: false, last: install ?? installing.last } });
    } else if (!installing.away) {
      publish({ installing: { ...installing, away: true } });
    }
  } else if (install !== undefined && !ended(install)) {
    // An update that another page (or an earlier visit) started.
    publish({ installing: { phase: "following", since: Date.now(), away: false, last: install } });
  }
  clearTimeout(followTimer);
  if (snapshot.installing.phase === "following") followTimer = setTimeout(() => void refresh(true), FOLLOW_MS);
}

function refresh(fresh = false): Promise<void> {
  asking ??= ask(fresh ? { t: "cupola.update.status", fresh: true } : { t: "cupola.update.status" })
    .then(
      (answer): CupolaUpdate => answer,
      (): CupolaUpdate => ({ state: "unknown" }),
    )
    .then((answer) => {
      // A computer away restarting for an update keeps showing what it said last, with the update's progress.
      if (answer.state !== "unknown" || snapshot.installing.phase !== "following") publish({ status: answer });
      follow(answer);
    })
    .finally(() => {
      asking = undefined;
    });
  return asking;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refresh();
    const poll = () => {
      timer = setTimeout(() => void refresh().finally(poll), POLL_MS);
    };
    poll();
    // The computer reconnected, perhaps on the new version: ask now.
    unlisten = onLinkChange((phase) => {
      if (phase === "connected") void refresh(true);
      else if (snapshot.installing.phase === "following" && !snapshot.installing.away) {
        publish({ installing: { ...snapshot.installing, away: true } });
      }
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearTimeout(timer);
      clearTimeout(followTimer);
      unlisten?.();
      unlisten = undefined;
    }
  };
}

/** Asks the computer again now, past the worker's minute-long answer (About's Check again). */
export async function checkCupolaUpdate(): Promise<void> {
  // A question already on its way may carry an older answer: wait for it, then ask fresh.
  if (asking !== undefined) await asking;
  await refresh(true);
}

/** Install update: the computer runs `cupola update`; this page follows it until it ends. */
export async function installCupolaUpdate(): Promise<void> {
  const { phase } = snapshot.installing;
  if (phase === "asking" || phase === "following") return;
  publish({ installing: { phase: "asking" } });
  let answer: CupolaUpdateInstallResult;
  try {
    answer = (await chrome.runtime.sendMessage({ t: UPDATE_INSTALL_MESSAGE })) as CupolaUpdateInstallResult;
  } catch {
    publish({ installing: { phase: "refused", reason: "Cupola in Chrome didn't answer. Reload this page and try again." } });
    return;
  }
  if (!answer.ok) {
    publish({ installing: { phase: "refused", reason: answer.reason } });
    return;
  }
  publish({ installing: { phase: "following", since: Date.now(), away: false, last: answer.install } });
  if (asking !== undefined) await asking;
  await refresh(true);
}

/** The computer's Cupola version and whether a newer release is out. */
export function useCupolaUpdate(): CupolaUpdate {
  return useSyncExternalStore(subscribe, () => snapshot.status);
}

/** This page's Install update. */
export function useInstalling(): Installing {
  return useSyncExternalStore(subscribe, () => snapshot.installing);
}

export const availableTitle = (update: Extract<CupolaUpdate, { state: "available" }>): string => `Cupola ${update.latestVersion} is available`;

/** Why the update runs on the computer, and that the command below is what to run there. */
export const RUN_ON_COMPUTER = "Cupola restarts to update, so run this on the computer:";

/** Whether this computer installs an update itself (Install update) or only names the command. */
export const installsItself = (update: CupolaUpdate): boolean => update.state === "available" && update.canInstall === true;

export const availableDetail = (update: Extract<CupolaUpdate, { state: "available" }>): string =>
  installsItself(update)
    ? `This computer runs Cupola ${update.version}. Installing restarts Cupola there; Cupola in Chrome reconnects by itself.`
    : `This computer runs Cupola ${update.version}. ${RUN_ON_COMPUTER}`;

/** Where an update is, in a sentence. */
export function stepText(install: CupolaUpdateInstall, away: boolean): string {
  const to = install.to === undefined ? "the new version" : `Cupola ${install.to}`;
  const version = install.to === undefined ? "the new version" : `version ${install.to}`;
  // The computer goes away during an update only to restart, whichever step the page saw last.
  if (away && !(install.step === "done" || install.step === "upToDate" || install.step === "failed")) {
    return `Cupola is restarting on the computer with ${version}. Cupola in Chrome reconnects when it's back…`;
  }
  switch (install.step) {
    case "starting":
    case "checking":
      return "Getting the update ready…";
    case "downloading":
      return `Downloading ${to}…`;
    case "verifying":
      return `Checking ${to}…`;
    case "restarting":
      return `Restarting Cupola on the computer with ${version}…`;
    case "done":
      return `Updated to ${to}.`;
    case "upToDate":
      return `Cupola ${install.from} is already the newest version.`;
    case "failed":
      return `The update didn't finish. ${install.reason ?? "Try again."}`;
  }
}

/**
 * What an Install update shows: the button, then where the update is, or why it did not start or
 * finish. Ends the computer reports (Updated to …, a failure) show until the next check.
 */
export function InstallUpdate({ update, size = "sm" }: { readonly update: Extract<CupolaUpdate, { state: "available" }>; readonly size?: "sm" | "xs" }) {
  const installing = useInstalling();
  const [now, setNow] = useState(() => Date.now());
  const following = installing.phase === "following";
  useEffect(() => {
    if (!following) return;
    const tick = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(tick);
  }, [following]);
  const busy = installing.phase === "asking" || following;
  const told = update.install;
  let line: { readonly text: string; readonly step: string; readonly problem: boolean } | undefined;
  if (installing.phase === "refused") line = { text: installing.reason, step: "refused", problem: true };
  else if (following) {
    const last = installing.last ?? { step: "starting" as const, from: update.version };
    const slow = installing.away && now - installing.since > SLOW_MS;
    line = {
      text: slow ? `${stepText(last, true)} This is taking longer than usual; check that the computer is on.` : stepText(last, installing.away),
      step: installing.away ? "away" : last.step,
      problem: false,
    };
  } else if (installing.phase === "asking") line = { text: "Asking the computer to update…", step: "asking", problem: false };
  else if (told !== undefined && told.step === "failed") line = { text: stepText(told, false), step: "failed", problem: true };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button size={size} data-testid="cupola-update-install" disabled={busy} onClick={() => void installCupolaUpdate()}>
          {busy ? "Installing…" : told?.step === "failed" || installing.phase === "refused" ? "Try again" : "Install update"}
        </Button>
        {update.notes === undefined ? null : (
          <a
            className="text-xs underline underline-offset-2 text-muted-foreground hover:text-foreground"
            data-testid="cupola-update-notes"
            href={update.notes}
            target="_blank"
            rel="noreferrer"
          >
            What's new in Cupola {update.latestVersion}
          </a>
        )}
      </div>
      {line === undefined ? null : (
        <p
          role={line.problem ? "alert" : "status"}
          aria-live="polite"
          className={line.problem ? "text-destructive-foreground text-xs" : "text-muted-foreground text-xs"}
          data-testid="cupola-update-progress"
          data-step={line.step}
        >
          {line.text}
        </p>
      )}
    </div>
  );
}

/** The command to run on the computer, and a Copy button that says when it copied. */
export function UpdateCommand({ command }: { readonly command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const reset = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(reset);
  }, [copied]);
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-xs" data-testid="cupola-update-command">
        {command}
      </code>
      <Button
        size="compact"
        variant="outline"
        data-testid="cupola-update-copy"
        onClick={() =>
          void navigator.clipboard.writeText(command).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        <CopyIcon aria-hidden="true" />
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/**
 * How to update this computer: Install update when it installs itself (the command stays one click
 * away, for whoever prefers a terminal), else the command with Copy.
 */
export function UpdateControls({ update }: { readonly update: Extract<CupolaUpdate, { state: "available" }> }) {
  if (!installsItself(update)) return <UpdateCommand command={update.command} />;
  return (
    <div className="flex flex-col gap-2">
      <InstallUpdate update={update} />
      <details className="text-xs text-muted-foreground" data-testid="cupola-update-terminal">
        <summary className="cursor-pointer select-none">Update from a terminal instead</summary>
        <div className="pt-2">
          <UpdateCommand command={update.command} />
        </div>
      </details>
    </div>
  );
}
