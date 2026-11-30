/**
 * Why a paired computer is not connected, in one sentence, with the one action that helps. Shown on
 * the new tab, in the app's composer (in place of T3's "<computer> is reconnecting", through the
 * `useSystemComposerBanners` stand-in) and on the pairing page.
 *
 * - Nothing answers: "Cupola isn't running on this computer" + **Start Cupola**, a link to
 *   `cupola://start`. Cupola.app answers it by starting the host as at login
 *   (distribution/macos/app/Launcher.swift); the worker keeps retrying and the notice clears by
 *   itself once the computer answers.
 * - Start Cupola was clicked and the computer still does not answer after START_WAIT_MS: a page
 *   cannot tell whether a link to another program opened anything, so the worker asks Cupola on this
 *   computer (worker/host/native.ts, Chrome's native messaging) and the notice says what that knows
 *   (W18-CHROME-FIND-MOVED-HOST):
 *   - nothing registered with Chrome: "Cupola isn't installed on this computer" + the install page;
 *   - installed, no host runs: it did not start, how to start it + Start Cupola again;
 *   - a host runs but does not answer: that, and to restart it there (no button does that here);
 *   - no answer at all: it did not start, and the install page in case it is not installed.
 * - The computer stopped this browser (a different Cupola answers there, or it refuses this
 *   browser): the worker's sentence + **Pair again**, which opens the pairing page to pair again.
 *
 * The worker's answer comes from `cupola.pair.status` (`reason`, `action`), asked again whenever the
 * connection changes phase.
 */
import { CircleAlertIcon, WifiOffIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";

import { ask, onLinkChange, PAIR_PAGE, type PairStatus } from "../pages/control.ts";
import type { Installation } from "../worker/host/native.ts";

/** What Cupola.app answers by starting Cupola as at login. */
export const START_URL = "cupola://start";
/** Where Cupola is downloaded (the same page the first-run steps link). */
export const INSTALL_URL = "https://github.com/swaymun/cupola/releases/latest";
/** The pairing page, told to forget the stopped pairing and pair again at once. */
export const PAIR_AGAIN_URL = `${PAIR_PAGE}#again`;
/** How long after Start Cupola a still-silent computer is asked what it knows (native.ts). */
export const START_WAIT_MS = 30_000;
/** Chrome finds no Cupola registered on this computer. */
export const NOT_INSTALLED = "Cupola isn't installed on this computer.";
/** Cupola is installed here and no host runs. */
export const NOT_STARTED = "Cupola is installed but didn't start. Run cupola start in a terminal on this computer.";
/** A host runs here and does not answer this browser. */
export const NOT_ANSWERING = "Cupola is running on this computer but isn't answering. Restart Cupola there.";
/** Cupola on this computer could not be asked. */
export const NOT_KNOWN = "Cupola didn't start on this computer. If it isn't installed, get it here.";

export type ReconnectNotice =
  | { readonly kind: "notRunning"; readonly sentence: string }
  | { readonly kind: "starting"; readonly sentence: string }
  | { readonly kind: "notInstalled"; readonly sentence: string }
  | { readonly kind: "notStarted"; readonly sentence: string }
  | { readonly kind: "notAnswering"; readonly sentence: string }
  | { readonly kind: "notKnown"; readonly sentence: string }
  | { readonly kind: "pairAgain"; readonly sentence: string };

/** After the wait: what Cupola on this computer said, as the notice. */
const AFTER_WAIT: Readonly<Record<Installation, ReconnectNotice>> = {
  absent: { kind: "notInstalled", sentence: NOT_INSTALLED },
  stopped: { kind: "notStarted", sentence: NOT_STARTED },
  running: { kind: "notAnswering", sentence: NOT_ANSWERING },
  unknown: { kind: "notKnown", sentence: NOT_KNOWN },
};

/** The paired computer's status as the worker says it now, asked again on every change of phase. */
export function usePairStatus(): PairStatus | null {
  const [status, setStatus] = useState<PairStatus | null>(null);
  useEffect(() => {
    let live = true;
    const read = () =>
      void ask({ t: "cupola.pair.status" }).then(
        (next) => {
          if (live) setStatus(next);
        },
        () => {},
      );
    read();
    const stop = onLinkChange(read);
    return () => {
      live = false;
      stop();
    };
  }, []);
  return status;
}

/** One page's notice: what the worker says, and whether Start Cupola was clicked here and when. */
export function useReconnectNotice(status: PairStatus | null): { readonly notice: ReconnectNotice | null; readonly onStart: () => void } {
  const [startedAtMs, setStartedAtMs] = useState<number | null>(null);
  /** What Cupola on this computer said once the wait ended; null before. */
  const [known, setKnown] = useState<Installation | null>(null);
  const action = status?.state === "connected" && status.connection !== "connected" ? status.action : undefined;
  // Connected again (or stopped for another reason): a later outage starts over.
  useEffect(() => {
    if (action !== "startCupola") setStartedAtMs(null);
  }, [action]);
  useEffect(() => {
    setKnown(null);
    if (startedAtMs === null) return;
    let live = true;
    const timer = window.setTimeout(
      () =>
        void ask({ t: "cupola.computer.installed" }).then(
          (answer) => live && setKnown(answer),
          () => live && setKnown("unknown"),
        ),
      Math.max(0, startedAtMs + START_WAIT_MS - Date.now()),
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [startedAtMs]);
  const onStart = () => setStartedAtMs(Date.now());
  if (status === null || action === undefined || status.reason === undefined) return { notice: null, onStart };
  if (action === "pairAgain") return { notice: { kind: "pairAgain", sentence: status.reason }, onStart };
  if (startedAtMs === null) return { notice: { kind: "notRunning", sentence: status.reason }, onStart };
  if (known === null) return { notice: { kind: "starting", sentence: "Starting Cupola on this computer…" }, onStart };
  return { notice: AFTER_WAIT[known], onStart };
}

/** The notice's one action, at the size the place it shows in uses. */
export function ReconnectAction(props: {
  readonly notice: ReconnectNotice;
  readonly onStart: () => void;
  readonly size: "xs" | "sm";
  /** On the pairing page, Pair again is that page's own button. */
  readonly onPairAgain?: () => void;
}) {
  const { notice, size } = props;
  const variant = size === "xs" ? "outline" : "default";
  switch (notice.kind) {
    case "notRunning":
    case "notStarted":
      // A click on a link (a person's gesture) is what lets Chrome hand cupola:// to Cupola.app.
      return (
        <Button size={size} variant={variant} data-testid="reconnect-start" render={<a href={START_URL} />} onClick={props.onStart}>
          Start Cupola
        </Button>
      );
    case "starting":
      return (
        <Button size={size} variant={variant} data-testid="reconnect-start" disabled>
          Starting…
        </Button>
      );
    case "notAnswering":
      // Restarting a running Cupola is done on the computer; no button here does it.
      return null;
    case "notInstalled":
    case "notKnown":
      return (
        <Button
          size={size}
          variant={variant}
          data-testid="reconnect-install"
          render={<a href={INSTALL_URL} target="_blank" rel="noreferrer noopener" />}
        >
          Get Cupola
        </Button>
      );
    case "pairAgain":
      return props.onPairAgain !== undefined ? (
        <Button size={size} variant={variant} data-testid="reconnect-pair" onClick={props.onPairAgain}>
          Pair again
        </Button>
      ) : (
        <Button size={size} variant={variant} data-testid="reconnect-pair" render={<a href={chrome.runtime.getURL(PAIR_AGAIN_URL)} />}>
          Pair again
        </Button>
      );
  }
}

/** The notice as one card in a composer's banner stack (T3's own cards). */
export function reconnectBanner(notice: ReconnectNotice, onStart: () => void): ComposerBannerStackItem {
  return {
    id: "cupola-reconnect",
    variant: notice.kind === "pairAgain" ? "error" : "warning",
    group: "environment",
    icon: notice.kind === "pairAgain" ? <CircleAlertIcon /> : <WifiOffIcon />,
    title: (
      <span data-testid="reconnect-banner" data-kind={notice.kind}>
        {notice.sentence}
      </span>
    ),
    actions: <ReconnectAction notice={notice} onStart={onStart} size="xs" />,
  };
}

/** The app composer's notice (the `useSystemComposerBanners` stand-in), or null while connected. */
export function useReconnectBanner(): ComposerBannerStackItem | null {
  const status = usePairStatus();
  const { notice, onStart } = useReconnectNotice(status);
  return notice === null ? null : reconnectBanner(notice, onStart);
}
