/**
 * The toolbar button's count: how many chats on the paired computer wait for the person to answer
 * an approval or a question (T3's `pendingRuntimeRequest`, as the app shows it in the chat). It
 * follows the worker's live shell (host/shellCache.ts) and is cleared when nothing waits, when the
 * computer is not connected and when nothing is paired, so it never shows an old count.
 */
import type { Shell } from "./host/newChat.ts";

/** Chats waiting on the person; a question the run keeps working past (`blocking: false`) does not count. */
export function pendingApprovals(shell: Shell | undefined): number {
  if (shell === undefined) return 0;
  return shell.threads.filter(
    (thread) =>
      (thread.archivedAt ?? null) === null &&
      thread.pendingRuntimeRequest != null &&
      thread.pendingRuntimeRequest.blocking !== false,
  ).length;
}

/** The button's badge text: the count, `99+` beyond that, nothing at zero. */
export function badgeText(count: number): string {
  return count <= 0 ? "" : count > 99 ? "99+" : String(count);
}

/** What the button says to a screen reader and on hover. */
export function badgeTitle(count: number): string {
  if (count <= 0) return "Cupola";
  return count === 1 ? "Cupola: 1 chat is waiting for your answer" : `Cupola: ${count} chats are waiting for your answer`;
}

let shown: number | undefined;

/** Shows `count` on the toolbar button; repeats of the same count do nothing. */
export function showApprovalBadge(count: number): void {
  if (count === shown) return;
  shown = count;
  void chrome.action.setBadgeText({ text: badgeText(count) }).catch(() => {});
  void chrome.action.setTitle({ title: badgeTitle(count) }).catch(() => {});
  if (count > 0) {
    void chrome.action.setBadgeBackgroundColor({ color: "#d93025" }).catch(() => {});
    void chrome.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => {});
  }
}
