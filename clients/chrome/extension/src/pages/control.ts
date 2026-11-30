/** The pages' side of the control interface (../worker/control.ts, CONTROL.md). */
import { CHATS_KEY, COMPUTERS_STATE_KEY, LINK_PHASE_KEY } from "../seam/protocol.ts";
import type { ControlRequest, ControlResponse } from "../worker/control.ts";

export type { ChatChoice, ComposerOptions, ComposerProject, ComputerSummary, PairStatus, RecentChat } from "../worker/control.ts";
export { chatPagePath, PAIR_PAGE } from "../worker/control.ts";

/**
 * Calls `listener` when the connection to the computer changes phase (paired, connected, lost,
 * forgotten); returns the unsubscribe. Pages ask again then, rather than on a timer.
 */
export function onLinkChange(listener: (phase: string) => void): () => void {
  const heard = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "session" && LINK_PHASE_KEY in changes) listener(String(changes[LINK_PHASE_KEY]?.newValue ?? "none"));
  };
  chrome.storage.onChanged.addListener(heard);
  return () => chrome.storage.onChanged.removeListener(heard);
}

/**
 * Calls `listener` when a computer is paired or forgotten, or any paired computer's connection
 * changes phase; returns the unsubscribe.
 */
export function onComputersChange(listener: () => void): () => void {
  const heard = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "session" && COMPUTERS_STATE_KEY in changes) listener();
  };
  chrome.storage.onChanged.addListener(heard);
  return () => chrome.storage.onChanged.removeListener(heard);
}

/**
 * Calls `listener` when the computer's recent chats change (a chat started, moved or went, from any
 * device); returns the unsubscribe. The worker says it only while it follows the computer's chats.
 */
export function onChatsChange(listener: () => void): () => void {
  const heard = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "session" && CHATS_KEY in changes) listener();
  };
  chrome.storage.onChanged.addListener(heard);
  return () => chrome.storage.onChanged.removeListener(heard);
}

/** Sends one control message to the service worker and returns its answer. */
export function ask<R extends ControlRequest>(request: R): Promise<ControlResponse<R["t"]>> {
  return chrome.runtime.sendMessage(request) as Promise<ControlResponse<R["t"]>>;
}

/** Command on a Mac, Control elsewhere: the key that turns Return into "start a chat". */
export const isMac = /^Mac/i.test(navigator.platform);
export const chatKeyLabel = isMac ? "⌘" : "Ctrl";

/**
 * Asks the app page a tab opens next to show T3's Add project (src/app/prelude.ts reads it once).
 * Session storage belongs to the tab, so no other tab opens it.
 */
export const OPEN_ADD_PROJECT_KEY = "cupola.app.openAddProject";
