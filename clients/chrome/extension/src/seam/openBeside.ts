import { isBesideUrl, type OpenBesideResult } from "../worker/openBeside.ts";

/**
 * Opens a web address beside this tab: in Chrome's split view with it, or as the next tab in its
 * window and tab group (the worker's `cupola.tab.openBeside`, CONTROL.md). Anything that is not
 * http or https, or that the worker could not open, goes to `fallback` (upstream's own behavior).
 */
export function cupolaOpenBeside(url: string, fallback: () => void): void {
  if (!isBesideUrl(url)) return fallback();
  void (chrome.runtime.sendMessage({ t: "cupola.tab.openBeside", url }) as Promise<OpenBesideResult | undefined>).then(
    (result) => {
      if (result?.ok !== true) fallback();
    },
    () => fallback(),
  );
}

