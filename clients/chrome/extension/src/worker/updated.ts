/**
 * The "Cupola updated" tab (pages/updated/): when Chrome updates the extension, one tab says what
 * changed and leads into Cupola's Settings. The extension carries T3's web app, so an update of the
 * app is an update of the extension.
 *
 * - First install opens nothing here: the pairing page's first run owns that.
 * - A reload at the same version (Developer mode's reload, `chrome.runtime.reload()` from "Restart
 *   to update" when nothing newer had arrived) opens nothing.
 * - An update while the page is already open reuses that tab rather than opening another.
 */
export const UPDATED_PAGE = "updated.html";

/** The part of `chrome.runtime.InstalledDetails` this reads. */
export interface InstallEvent {
  readonly reason: string;
  readonly previousVersion?: string | undefined;
}

/** The page to open for one `onInstalled` event, or undefined when it opens none. */
export function updatedPagePath(event: InstallEvent, version: string): string | undefined {
  if (event.reason !== "update") return undefined;
  const previous = event.previousVersion?.trim();
  if (previous === undefined || previous === "" || previous === version) return undefined;
  return `${UPDATED_PAGE}?from=${encodeURIComponent(previous)}`;
}

/**
 * Opens the page on an update. The event handled last is kept in `chrome.storage.session` as
 * `lastInstall` (diagnostics, like main.ts's `linkStarts`), after any tab it opened.
 */
export function serveUpdatedPage(): void {
  chrome.runtime.onInstalled.addListener((details) => {
    const version = chrome.runtime.getManifest().version;
    const path = updatedPagePath(details, version);
    void (path === undefined ? Promise.resolve() : openUpdatedPage(chrome.runtime.getURL(path)))
      .catch((error: unknown) => console.warn("Cupola: the Cupola updated page could not be opened.", error))
      .then(() =>
        chrome.storage.session.set({
          lastInstall: { reason: details.reason, previousVersion: details.previousVersion ?? null, version, opened: path !== undefined },
        }),
      );
  });
}

async function openUpdatedPage(url: string): Promise<void> {
  const [open] = await chrome.tabs.query({ url: `${chrome.runtime.getURL(UPDATED_PAGE)}*` });
  if (open?.id !== undefined) {
    await chrome.tabs.update(open.id, { url, active: true });
    return;
  }
  await chrome.tabs.create({ url });
}
