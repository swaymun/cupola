/**
 * Cupola's version skew: Cupola in Chrome and Cupola on the paired computer ship together at one
 * version, so this extension expects a computer at its own version. The comparison is T3's own
 * (`resolveVersionMismatch` in upstream's `versionSkew.ts`, which reports a server behind its
 * client), asked in both directions: once with the computer as the server, once with Chrome.
 *
 * - The computer is older: "Update Cupola on your computer", with the command Cupola's updater
 *   gives (Settings → About, cupolaUpdate.tsx). An update restarts Cupola there, so it runs there.
 * - Chrome is older: Chrome is asked to look for the newer extension
 *   (`chrome.runtime.requestUpdateCheck`), and "Restart to update" restarts the extension
 *   (`chrome.runtime.reload`), which installs one Chrome has downloaded. An extension loaded
 *   unpacked (`chrome.management.getSelf`'s installType "development") is one Chrome cannot update:
 *   no restart is offered, and the notice says where to update it.
 * - A development build of Cupola for Chrome (developmentBuild.ts), like a computer running Cupola
 *   from source, has no release version to compare: no notice either way.
 *
 * The notice shows in the chat composer's banner stack, where T3 shows its own version notices
 * (the `useSystemComposerBanners` stand-in), and in Settings → About. A dismissed notice stays
 * dismissed for that pair of versions, with T3's own dismissal store.
 */
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpCircleIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { dismissVersionMismatch, isVersionMismatchDismissed, resolveVersionMismatch } from "~/versionSkew";

import { useCupolaUpdate } from "./cupolaUpdate.tsx";
import { isDevelopmentBuild } from "./developmentBuild.ts";

/** What `cupola update` is called when the computer's own answer does not name it. */
export const UPDATE_COMMAND = "cupola update";

export type CupolaSkew =
  | { readonly kind: "computer-older"; readonly chrome: string; readonly computer: string; readonly command: string }
  | { readonly kind: "chrome-older"; readonly chrome: string; readonly computer: string };

/** The skew between this extension and the paired computer's Cupola, or null when they agree (or one is unknown). */
export function resolveCupolaSkew(chrome: string, computer: string | null, command: string = UPDATE_COMMAND): CupolaSkew | null {
  if (computer === null) return null;
  if (resolveVersionMismatch(computer, chrome) !== null) return { kind: "computer-older", chrome, computer, command };
  if (resolveVersionMismatch(chrome, computer) !== null) return { kind: "chrome-older", chrome, computer };
  return null;
}

const dismissalKey = (skew: CupolaSkew) => `cupola:${skew.kind}:${skew.chrome}:${skew.computer}`;

/** The skew for this page, from the computer's Cupola version (cupolaUpdate.tsx). */
export function useCupolaSkew(): CupolaSkew | null {
  const update = useCupolaUpdate();
  // A computer running Cupola from source, or a development build of this extension, has no
  // release version to compare with the other's.
  if (update.state === "unknown" || update.state === "development" || isDevelopmentBuild(chrome.runtime.getManifest())) return null;
  return resolveCupolaSkew(chrome.runtime.getManifest().version, update.version, update.state === "available" ? update.command : UPDATE_COMMAND);
}

// --- Chrome's update check, once per page --------------------------------------------------------

/**
 * What Chrome said when asked for a newer Cupola: still asking, one is ready, none yet, or this
 * extension was loaded unpacked, which Chrome never updates.
 */
export type ChromeUpdateCheck = "checking" | "ready" | "none" | "unpacked";

let check: ChromeUpdateCheck = "checking";
let asked = false;
const checkListeners = new Set<() => void>();

function setCheck(next: ChromeUpdateCheck) {
  check = next;
  for (const listener of checkListeners) listener();
}

/** Whether Chrome installed this extension unpacked (Load unpacked or --load-extension); false when it cannot say. */
async function loadedUnpacked(): Promise<boolean> {
  try {
    return (await chrome.management.getSelf()).installType === "development";
  } catch {
    return false;
  }
}

async function askChrome() {
  if (asked) return;
  asked = true;
  if (await loadedUnpacked()) return setCheck("unpacked");
  chrome.runtime.onUpdateAvailable.addListener(() => setCheck("ready"));
  // A throttled extension answers throttled or an error: none yet.
  chrome.runtime.requestUpdateCheck().then(
    (result) => setCheck(result.status === "update_available" ? "ready" : check === "ready" ? "ready" : "none"),
    () => setCheck(check === "ready" ? "ready" : "none"),
  );
}

/** Chrome's answer, asked only once this page finds Chrome's Cupola older than the computer's. */
export function useChromeUpdateCheck(skew: CupolaSkew | null): ChromeUpdateCheck {
  const older = skew?.kind === "chrome-older";
  useEffect(() => {
    if (older) void askChrome();
  }, [older]);
  return useSyncExternalStore(
    (listener) => {
      checkListeners.add(listener);
      return () => checkListeners.delete(listener);
    },
    () => check,
  );
}

// --- Wording -------------------------------------------------------------------------------------

export const skewTitle = (skew: CupolaSkew): string =>
  skew.kind === "computer-older" ? "Update Cupola on your computer" : "Update Cupola in Chrome";

export function skewDetail(skew: CupolaSkew, chromeCheck: ChromeUpdateCheck): string {
  const versions = `This computer runs Cupola ${skew.computer} and Chrome has Cupola ${skew.chrome}.`;
  if (skew.kind === "computer-older") return `${versions} Some of Cupola in Chrome needs the newer Cupola on the computer.`;
  switch (chromeCheck) {
    case "checking":
      return `${versions} Looking for the newer Cupola for Chrome…`;
    case "ready":
      return `${versions} The newer Cupola for Chrome is ready. Restart to update.`;
    case "none":
      return `${versions} Chrome has not downloaded the newer Cupola yet. Restart to update; if this notice stays, update the extension from where you installed it.`;
    case "unpacked":
      return `${versions} Chrome cannot update a Cupola for Chrome loaded from a folder. Replace that folder with the newer Cupola for Chrome, then select Reload for Cupola on chrome://extensions.`;
  }
}

/** Restarting installs only an update Chrome can apply: never while asking, nor for an unpacked extension. */
export const offersRestart = (skew: CupolaSkew, chromeCheck: ChromeUpdateCheck): boolean =>
  skew.kind === "chrome-older" && (chromeCheck === "ready" || chromeCheck === "none");

export function RestartButton({ size }: { readonly size: "xs" | "sm" }) {
  return (
    <Button size={size} variant={size === "xs" ? "ghost" : "outline"} data-testid="cupola-skew-restart" onClick={() => chrome.runtime.reload()}>
      Restart to update
    </Button>
  );
}

function OpenUpdater() {
  const navigate = useNavigate();
  return (
    <Button size="xs" variant="ghost" data-testid="cupola-skew-updater" onClick={() => void navigate({ to: "/settings/about" })}>
      Open updater
    </Button>
  );
}

/** The composer's banner for a skew (useSystemComposerBanners stand-in), or null. */
export function useCupolaSkewBanner(): ComposerBannerStackItem | null {
  const skew = useCupolaSkew();
  const chromeCheck = useChromeUpdateCheck(skew);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  if (skew === null) return null;
  const key = dismissalKey(skew);
  if (dismissed.has(key) || isVersionMismatchDismissed(key)) return null;
  return {
    id: `cupola-version-skew:${key}`,
    variant: "warning",
    group: "environment",
    icon: <ArrowUpCircleIcon />,
    title: <span data-testid="cupola-skew-banner" data-kind={skew.kind}>{skewTitle(skew)}</span>,
    description: skewDetail(skew, chromeCheck),
    actions: skew.kind === "computer-older" ? <OpenUpdater /> : offersRestart(skew, chromeCheck) ? <RestartButton size="xs" /> : null,
    dismissLabel: "Dismiss version notice",
    onDismiss: () => {
      dismissVersionMismatch(key);
      setDismissed((current) => new Set(current).add(key));
    },
  };
}
