/**
 * Opens a web page beside the Cupola tab that asked: in Chrome's split view with that tab when the
 * browser offers it to extensions (`chrome.tabs.create({ splitWithTabId })`, Chrome 155), else as
 * the next tab in the same window and tab group. The new tab is focused. The asking tab is never
 * navigated, and no other tab is moved, grouped or split. CONTROL.md: `cupola.tab.openBeside`.
 */

export type OpenBesideResult =
  | { readonly ok: true; readonly tabId: number; readonly split: boolean }
  | { readonly ok: false; readonly reason: string };

/** Only web pages and local servers open beside a chat; other schemes keep the page's behavior. */
export function isBesideUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const NO_GROUP = -1;
const NO_SPLIT = -1;

/** Chrome 155 added split view for extensions: `createSplit` and `create({ splitWithTabId })` together. */
function splitViewOffered(): boolean {
  return typeof (chrome.tabs as { createSplit?: unknown }).createSplit === "function";
}

type SplitCreate = chrome.tabs.CreateProperties & { splitWithTabId?: number };

export async function openBeside(url: string, from: chrome.tabs.Tab | undefined): Promise<OpenBesideResult> {
  if (!isBesideUrl(url)) return { ok: false, reason: "Only web addresses open beside a chat." };
  if (from?.id === undefined || from.windowId === undefined) {
    // Not asked from a tab (a popup, say): an ordinary new tab.
    const tab = await chrome.tabs.create({ url, active: true });
    return { ok: true, tabId: tab.id ?? -1, split: false };
  }
  const chatId = from.id;
  const chat = await chrome.tabs.get(chatId);
  const groupId = chat.groupId ?? NO_GROUP;
  const splitId = chat.splitViewId ?? NO_SPLIT;
  const base: SplitCreate = { url, windowId: chat.windowId, active: true, openerTabId: chatId };

  let opened: chrome.tabs.Tab | undefined;
  let split = false;
  // Split view needs an unsplit, unpinned chat tab (a split pair shares pinned state).
  if (splitViewOffered() && splitId === NO_SPLIT && !chat.pinned) {
    try {
      const beside: SplitCreate = { ...base, splitWithTabId: chatId };
      opened = await chrome.tabs.create(beside);
      split = true;
    } catch (error) {
      // Split view switched off or refused for this window: fall through to the next tab.
      console.warn("Cupola: split view refused; opening the next tab instead.", error);
    }
  }
  if (opened === undefined) {
    opened = await chrome.tabs.create({ ...base, index: await indexAfter(chat, splitId) });
  }
  const tabId = opened.id;
  if (tabId === undefined) return { ok: false, reason: "Chrome did not open the page." };

  // Next to a tab group's last tab Chrome leaves the new tab outside it; put it in the chat's group.
  if (groupId !== NO_GROUP && opened.groupId !== groupId) {
    try {
      await chrome.tabs.group({ groupId, tabIds: tabId });
    } catch (error) {
      console.warn("Cupola: could not add the page to the chat's tab group.", error);
    }
  }
  if (split) {
    // A split pair must share a group, so Chrome groups the new tab with the chat by itself; check.
    const now = await chrome.tabs.get(tabId);
    split = (now.splitViewId ?? NO_SPLIT) !== NO_SPLIT;
  }
  await chrome.windows.update(chat.windowId, { focused: true });
  return { ok: true, tabId, split };
}

/** Right after the chat, or after its split partner when the chat is already in a split view. */
async function indexAfter(chat: chrome.tabs.Tab, splitId: number): Promise<number> {
  if (splitId === NO_SPLIT) return chat.index + 1;
  const pair = await chrome.tabs.query({ windowId: chat.windowId });
  const last = Math.max(chat.index, ...pair.filter((tab) => tab.splitViewId === splitId).map((tab) => tab.index));
  return last + 1;
}
