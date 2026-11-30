/**
 * "Moving your chats… 412 of 1,280": shown on app tabs (src/app/prelude.ts) and the new tab while
 * the computer moves the previous host's chats on its first start (worker: host/upgrade.ts). It
 * asks the worker every few seconds while the move runs, says when the move it watched has
 * finished, and shows nothing when there is nothing to move. With nothing to move (`none`) it stops
 * asking, and asks once more only when the connection to the computer changes (a page opened
 * before the computer answered hears `none` too).
 *
 * Its classes are ones upstream's app also uses: the app page's stylesheet only scans upstream's
 * sources.
 */
import { CheckIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";

import { IMPORTING_BANNER, importedText, importingText, useT3Import } from "../app/t3Import.tsx";
import type { UpgradeStatus } from "../worker/control.ts";
import { ask, onLinkChange } from "./control.ts";

const RUNNING_POLL_MS = 2_000;
/** A failed move is asked about again now and then: the computer may try it again. */
const FAILED_POLL_MS = 15_000;
const FINISHED_SHOWN_MS = 5_000;

/**
 * Where T3's own notices (its toasts) appear: top right, below the app's top bar. Set inline because
 * the app page's stylesheet has no class for it.
 */
const PLACE = {
  top: "calc(var(--workspace-topbar-height, 0px) + 1rem)",
  right: "1rem",
  maxWidth: "calc(100vw - 2rem)",
} as const;

/**
 * Upstream's spinner glyph with its own classes (components/ui/spinner.tsx), drawn here rather than
 * through `Spinner`: since T3 Code v0.1.11 that component reads its label from GT, and on app tabs
 * this banner renders from the prelude, before the app sets GT up, where reading it throws and
 * takes the banner's root with it. The glyph is decorative: the banner's text says what is going on.
 */
function Working() {
  return (
    <LoaderCircleIcon
      ref={observeVisibleAnimation}
      aria-hidden="true"
      className="motion-safe:visible-animate-spin size-3.5 text-muted-foreground"
    />
  );
}

export type Shown = UpgradeStatus | { readonly state: "finished" };

/** The banner's text, e.g. "Moving your chats… 412 of 1,280". */
export function movingChatsText(status: UpgradeStatus): string | null {
  switch (status.state) {
    case "running":
      return status.done === undefined || status.total === undefined
        ? "Moving your chats…"
        : `Moving your chats… ${status.done.toLocaleString()} of ${status.total.toLocaleString()}`;
    case "failed":
      return status.reason;
    default:
      return null;
  }
}

/** How far the move is, as the computer says; `finished` once a move this page watched ended. */
export function useUpgradeStatus(): Shown {
  const [shown, setShown] = useState<Shown>({ state: "none" });
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sawRunning = false;
    const check = async () => {
      let status: UpgradeStatus;
      try {
        status = await ask({ t: "cupola.upgrade.status" });
      } catch {
        status = { state: "none" };
      }
      if (stopped) return;
      if (status.state === "running") sawRunning = true;
      if (status.state === "done") {
        // Only a move this page watched is worth a word; then the banner goes for good.
        if (sawRunning) {
          setShown({ state: "finished" });
          timer = setTimeout(() => setShown({ state: "none" }), FINISHED_SHOWN_MS);
        }
        return;
      }
      setShown(status);
      // Nothing to move: no more questions until the connection changes.
      if (status.state === "none") return;
      timer = setTimeout(check, status.state === "running" ? RUNNING_POLL_MS : FAILED_POLL_MS);
    };
    void check();
    const unlisten = onLinkChange((phase) => {
      if (phase !== "connected" || stopped) return;
      clearTimeout(timer);
      void check();
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      unlisten();
    };
  }, []);
  return shown;
}

/**
 * An import from T3 Code this page follows (src/app/t3Import.tsx) while no offer on the page shows
 * it: the empty chat list gives way to the chats as they arrive, so its progress continues here.
 */
function useImportBanner(): { readonly text: string; readonly running: boolean } | null {
  const imported = useT3Import({ passive: true });
  const [finishedShown, setFinishedShown] = useState(false);
  const { status, finishedHere, onScreen } = imported;
  useEffect(() => {
    if (!finishedHere) return;
    setFinishedShown(true);
    const timer = setTimeout(() => setFinishedShown(false), FINISHED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [finishedHere]);
  if (onScreen > 0) return null;
  if (status.state === "running") return { text: importingText(status).replace("Importing…", IMPORTING_BANNER), running: true };
  if (finishedShown && status.state === "done") return { text: importedText(status), running: false };
  return null;
}

export function MovingChatsBanner() {
  const shown = useUpgradeStatus();
  const importing = useImportBanner();
  // A failure stays dismissed while the page is open; the computer tries again on its next start.
  const [dismissed, setDismissed] = useState(false);
  const moving = shown.state === "finished" ? "Your chats are here." : movingChatsText(shown);
  if (moving === null && importing !== null) {
    return (
      <div className="pointer-events-none fixed z-50 flex justify-end" style={PLACE}>
        <div
          role="status"
          aria-live="polite"
          data-testid="t3-import-banner"
          className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground text-sm shadow-lg"
        >
          {importing.running ? (
            <Working />
          ) : (
            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 truncate tabular-nums">{importing.text}</span>
        </div>
      </div>
    );
  }
  const text = moving;
  if (text === null || (dismissed && shown.state === "failed")) return null;
  return (
    <div className="pointer-events-none fixed z-50 flex justify-end" style={PLACE}>
      <div
        role="status"
        aria-live="polite"
        data-testid="moving-chats"
        data-state={shown.state}
        className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground text-sm shadow-lg"
      >
        {shown.state === "running" ? (
          <Working />
        ) : shown.state === "finished" ? (
          <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <span className="min-w-0 truncate tabular-nums">{text}</span>
        {shown.state === "failed" ? (
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setDismissed(true)}
            className="-mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
