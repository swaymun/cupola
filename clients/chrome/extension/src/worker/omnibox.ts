/**
 * The address bar keyword `c`: `c <prompt>` starts a chat; the suggestions under it are recent
 * chats whose title matches, and choosing one opens it. Chat started here uses the last computer,
 * Project, agent and model, as the link decides; there are no pickers in the address bar.
 *
 * The decisions are pure functions (suggestionsFor, enteredAction) so they can be tested without
 * Chrome; serveOmnibox wires them to chrome.omnibox and chrome.tabs.
 */
import { chatPagePath, PAIR_PAGE, type Control, type RecentChat } from "./control.ts";

export const SUGGESTION_LIMIT = 5;
/** What a chat suggestion puts in the address bar, followed by the chat's title. */
export const CONTINUE_PREFIX = "Continue: ";

/** Omnibox descriptions are XML: everything a person typed or a title holds is escaped. */
export function escapeOmnibox(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export interface Suggestion {
  readonly content: string;
  readonly description: string;
}

export interface Suggestions {
  /** The first row, chosen by pressing Return. */
  readonly defaultDescription: string;
  readonly suggestions: ReadonlyArray<Suggestion>;
}

/** The rows under `c <text>`: start a chat with the text, then matching recent chats. */
export function suggestionsFor(
  text: string,
  chats: ReadonlyArray<RecentChat>,
  paired: boolean,
): Suggestions {
  const prompt = text.trim();
  if (!paired) {
    return {
      defaultDescription: "Pair Cupola with your computer to start chats here",
      suggestions: [],
    };
  }
  const defaultDescription =
    prompt === ""
      ? "Start a chat: <dim>type what you want the agent to do</dim>"
      : `Start a chat: <match>${escapeOmnibox(prompt)}</match>`;
  const seen = new Set<string>();
  const suggestions: Array<Suggestion> = [];
  for (const chat of chats) {
    const content = `${CONTINUE_PREFIX}${chat.title}`;
    // Chrome drops a row whose content repeats another's or equals the typed text.
    if (seen.has(content) || content === text) continue;
    seen.add(content);
    const project = chat.project === "" ? "" : ` <dim>· ${escapeOmnibox(chat.project)}</dim>`;
    suggestions.push({
      content,
      description: `Continue <match>${escapeOmnibox(chat.title)}</match>${project}`,
    });
    if (suggestions.length === SUGGESTION_LIMIT) break;
  }
  return { defaultDescription, suggestions };
}

export type Disposition = "currentTab" | "newForegroundTab" | "newBackgroundTab";

export type EnteredAction =
  | { readonly kind: "start"; readonly prompt: string; readonly disposition: Disposition }
  | { readonly kind: "open"; readonly path: string; readonly disposition: Disposition };

/** The chat a `Continue: <title>` row names, if `chats` has it. */
export function chatForContent(
  text: string,
  chats: ReadonlyArray<RecentChat>,
): RecentChat | undefined {
  if (!text.startsWith(CONTINUE_PREFIX)) return undefined;
  const title = text.slice(CONTINUE_PREFIX.length);
  return chats.find((chat) => chat.title === title);
}

/**
 * What Return does with `text` (the typed text, or the content of the chosen row). `chats` is the
 * recent-chats answer for the title in a `Continue:` row.
 */
export function enteredAction(
  text: string,
  disposition: Disposition,
  chats: ReadonlyArray<RecentChat>,
  paired: boolean,
): EnteredAction {
  if (!paired) return { kind: "open", path: PAIR_PAGE, disposition };
  const chat = chatForContent(text, chats);
  if (chat !== undefined) {
    return { kind: "open", path: chatPagePath(chat.environmentId, chat.id), disposition };
  }
  const prompt = text.trim();
  if (prompt === "") return { kind: "open", path: "index.html", disposition };
  return { kind: "start", prompt, disposition };
}

/** Opens an extension page the way the address bar asked: this tab, a new tab, or a background tab. */
export async function openWithDisposition(path: string, disposition: Disposition): Promise<void> {
  const url = chrome.runtime.getURL(path);
  if (disposition === "currentTab") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined) {
      await chrome.tabs.update(tab.id, { url });
      return;
    }
  }
  await chrome.tabs.create({ url, active: disposition !== "newBackgroundTab" });
}

/** Registers the keyword's listeners. The keyword itself is `omnibox.keyword` in manifest.json. */
export function serveOmnibox(control: Control): void {
  const paired = async () => (await control.pairStatus()).state === "connected";

  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    void (async () => {
      const isPaired = await paired();
      const { chats } = isPaired
        ? await control.recentChats(text.trim(), SUGGESTION_LIMIT)
        : { chats: [] };
      const result = suggestionsFor(text, chats, isPaired);
      chrome.omnibox.setDefaultSuggestion({ description: result.defaultDescription });
      suggest([...result.suggestions]);
    })();
  });

  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    void (async () => {
      const isPaired = await paired();
      const title = text.startsWith(CONTINUE_PREFIX) ? text.slice(CONTINUE_PREFIX.length) : "";
      const { chats } =
        isPaired && title !== "" ? await control.recentChats(title, 50) : { chats: [] };
      const action = enteredAction(text, disposition, chats, isPaired);
      if (action.kind === "open") {
        await openWithDisposition(action.path, action.disposition);
        return;
      }
      const started = await control.startChat(action.prompt);
      if (started.ok) {
        await openWithDisposition(
          chatPagePath(started.environmentId, started.chatId),
          action.disposition,
        );
        return;
      }
      // The address bar cannot show a reason. Open the pairing page, which states the connection
      // and what to do about it.
      console.warn(`Cupola: the chat did not start. ${started.reason}`);
      await openWithDisposition(PAIR_PAGE, action.disposition);
    })();
  });
}
