/**
 * "Import N chats from T3 Code": the computer reads the chats T3 Code keeps on it (`~/.t3`),
 * skips the ones Cupola already has, and can run again safely (worker: host/upgrade.ts; host:
 * clients/t3/cupola/server/src/t3Import.ts). Offered in three places, which share one status per
 * page and one poll while an import runs:
 *
 * - T3's welcome page, Projects step (`WelcomeImportRow`, registered from prelude.ts into
 *   upstream's `onboarding/welcomeExtraRows.ts`, patch 002);
 * - the empty chat list (`ImportHero`, used by the NoProjectsHero stand-in);
 * - Settings → Threads (t3ImportSection.tsx).
 *
 * Each says what the computer said: how many chats are new, how many it brought before have new
 * messages, how far an import is, how many came in, or why it stopped. When there is nothing to import the welcome row and the hero show nothing.
 */
import { CheckIcon, DownloadIcon } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";

import { ask, onLinkChange } from "../pages/control.ts";
import type { T3ImportStatus } from "../worker/control.ts";

const RUNNING_POLL_MS = 1_000;
export const NOT_REACHED = "Cupola could not reach the computer. Try again.";

export type Loaded = { readonly state: "loading" } | T3ImportStatus;

/** The page's view of the import: its status and whether this page started the run it shows. */
export interface ImportView {
  readonly status: Loaded;
  /** True once an import this page started has ended; its `done` counts are this run's. */
  readonly finishedHere: boolean;
  /** How many offers on the page show the status now; the banner speaks only when none does. */
  readonly onScreen: number;
}

let view: ImportView = { status: { state: "loading" }, finishedHere: false, onScreen: 0 };
let asking: Promise<void> | undefined;
let startedHere = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function publish(next: ImportView): void {
  view = next;
  followLink();
  for (const listener of listeners) listener();
}

function follow(status: T3ImportStatus): void {
  clearTimeout(timer);
  const ended = startedHere && status.state !== "running";
  if (ended) startedHere = false;
  publish({ ...view, status, finishedHere: view.finishedHere || ended });
  if (status.state === "running") timer = setTimeout(() => void refresh(), RUNNING_POLL_MS);
}

function refresh(): Promise<void> {
  // One question at a time; places that appear together share it.
  asking ??= ask({ t: "cupola.t3import.status" })
    .then(follow, () => follow({ state: "failed", reason: NOT_REACHED }))
    .finally(() => {
      asking = undefined;
    });
  return asking;
}

/** Starts an import (or joins the one running) and follows it to its end. */
export async function startT3Import(): Promise<void> {
  startedHere = true;
  publish({ ...view, status: { state: "running" }, finishedHere: false });
  try {
    follow(await ask({ t: "cupola.t3import.start" }));
  } catch {
    follow({ state: "failed", reason: NOT_REACHED });
  }
}

// An answer from while the computer was away is asked again once it is connected.
let unlistenLink: (() => void) | undefined;
function followLink(): void {
  const away = view.status.state === "unavailable" && listeners.size > 0;
  if (away && unlistenLink === undefined) {
    unlistenLink = onLinkChange((phase) => {
      if (phase === "connected" && view.status.state === "unavailable") void refresh();
    });
  } else if (!away && unlistenLink !== undefined) {
    unlistenLink();
    unlistenLink = undefined;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  followLink();
  return () => {
    listeners.delete(listener);
    followLink();
  };
}

/**
 * The import's status on this page. Each place that offers the import asks the computer again when
 * it appears (T3 Code may have new chats since), unless a run is being followed; a passive caller
 * (the banner) only shows what the page already knows.
 */
export function useT3Import(options: { readonly passive?: boolean } = {}): ImportView {
  const passive = options.passive === true;
  useEffect(() => {
    if (passive || view.status.state === "running") return;
    void refresh();
  }, [passive]);
  return useSyncExternalStore(subscribe, () => view);
}

const chats = (count: number) => `${count.toLocaleString()} ${count === 1 ? "chat" : "chats"}`;

/** "Importing… 3 of 6", while a run goes. */
export function importingText(status: Extract<T3ImportStatus, { state: "running" }>): string {
  return status.done === undefined || status.total === undefined
    ? "Importing…"
    : `Importing… ${status.done.toLocaleString()} of ${status.total.toLocaleString()}`;
}

/**
 * The product name appears only in these fixed phrases (clients/chrome/scripts/check-brand.ts
 * allows exactly them): the owner asked for "Import N chats from T3 Code".
 */
export const FROM_T3_CODE = " from T3 Code";
export const WELCOME_TITLE = "Import your T3 Code chats";
export const WELCOME_DETAIL = "From T3 Code on this computer";
export const HERO_DETAIL = "T3 Code has chats on this computer. Import them to keep working on them here.";
export const IMPORTING_BANNER = "Importing your T3 Code chats…";

type Offer = Pick<Extract<T3ImportStatus, { state: "ready" }>, "newChats" | "updatedChats">;

/**
 * The offer's label: "Import 6 chats from T3 Code", or, when every chat is here and some have new
 * messages there, "Update 3 chats from T3 Code".
 */
export const offerLabel = ({ newChats, updatedChats }: Offer) =>
  newChats !== undefined
    ? `Import ${chats(newChats)}${FROM_T3_CODE}`
    : updatedChats !== undefined
      ? `Update ${chats(updatedChats)}${FROM_T3_CODE}`
      : "Import chats from T3 Code";

/** "3 chats have new messages": chats brought before that went on in the other app since. */
export const newMessagesText = (updatedChats: number) =>
  `${chats(updatedChats)} ${updatedChats === 1 ? "has" : "have"} new messages`;

/** What a finished run brought, e.g. "Imported 6 chats from T3 Code and updated 3." */
export function importedText(status: Extract<T3ImportStatus, { state: "done" }>): string {
  const updated = status.updated ?? 0;
  if (status.imported === 0 && updated === 0) return "Every T3 Code chat on this computer is already in Cupola.";
  const brought =
    status.imported === 0
      ? `Updated ${chats(updated)}${FROM_T3_CODE}`
      : `Imported ${chats(status.imported)}${FROM_T3_CODE}${updated === 0 ? "" : ` and updated ${updated.toLocaleString()}`}`;
  return status.skipped === 0
    ? `${brought}.`
    : `${brought}; ${status.skipped.toLocaleString()} were already in Cupola.`;
}

/** "Import 6 chats" or "Update 3 chats": the Settings row's button, whose row title already names the source. */
export const importCountLabel = ({ newChats, updatedChats }: Offer) =>
  newChats !== undefined ? `Import ${chats(newChats)}` : updatedChats !== undefined ? `Update ${chats(updatedChats)}` : "Import";

export function failedText(status: Extract<T3ImportStatus, { state: "failed" }>): string {
  return status.imported !== undefined && status.imported > 0
    ? `${status.reason} ${chats(status.imported)} came in before it stopped.`
    : status.reason;
}

/** Whether a place that only offers (the welcome row, the hero) has anything to show. */
export function offerShown({ status, finishedHere }: ImportView): boolean {
  switch (status.state) {
    case "ready":
      return (status.newChats ?? 0) > 0 || (status.updatedChats ?? 0) > 0;
    case "running":
    case "failed":
      return true;
    case "done":
      return finishedHere;
    default:
      return false;
  }
}

/** The action or progress: the offer's button, "Importing… n of m", the result, or Try again. */
export function ImportAction({ view: shown, size = "sm" }: { readonly view: ImportView; readonly size?: "sm" | "default" }) {
  useEffect(() => {
    publish({ ...view, onScreen: view.onScreen + 1 });
    return () => publish({ ...view, onScreen: view.onScreen - 1 });
  }, []);
  const { status } = shown;
  if (status.state === "running") {
    return (
      <span role="status" data-testid="t3-import-progress" className="inline-flex items-center gap-2 text-sm tabular-nums text-muted-foreground">
        <Spinner size="sm" tone="muted" aria-hidden="true" role="presentation" />
        {importingText(status)}
      </span>
    );
  }
  if (status.state === "done") {
    return (
      <span role="status" data-testid="t3-import-done" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
        <CheckIcon aria-hidden="true" className="size-4 shrink-0" />
        {importedText(status)}
      </span>
    );
  }
  if (status.state === "failed") {
    return (
      <Button size={size} variant="outline" data-testid="t3-import-offer" onClick={() => void startT3Import()}>
        Try again
      </Button>
    );
  }
  if (status.state !== "ready") return null;
  return (
    <Button size={size} data-testid="t3-import-offer" onClick={() => void startT3Import()}>
      <DownloadIcon aria-hidden="true" className="size-4" />
      {offerLabel(status)}
    </Button>
  );
}

/**
 * The welcome page's row, above T3's project scan: the same row shape as T3's own (an icon
 * column, a title and a muted line), with the action on the right.
 */
export function WelcomeImportRow() {
  const shown = useT3Import();
  if (!offerShown(shown)) return null;
  const { status } = shown;
  return (
    <div data-testid="welcome-t3-import" data-state={status.state} className="flex min-h-10 flex-wrap items-center gap-3 py-1">
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <DownloadIcon aria-hidden="true" className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{WELCOME_TITLE}</span>
        <span className="block text-xs text-muted-foreground">
          {status.state === "failed" ? failedText(status) : WELCOME_DETAIL}
        </span>
      </span>
      <ImportAction view={shown} size="sm" />
    </div>
  );
}
