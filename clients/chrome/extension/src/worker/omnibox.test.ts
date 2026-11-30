import { describe, expect, test } from "bun:test";

import type { RecentChat } from "./control.ts";
import { enteredAction, escapeOmnibox, suggestionsFor, type Disposition } from "./omnibox.ts";

const chat = (id: string, title: string, project = "cupola"): RecentChat => ({
  id,
  environmentId: "studio",
  title,
  project,
  computer: "Studio Mac",
  updatedAt: "2026-11-13T17:42:00.000Z",
});
const CHATS = [chat("a", "Fix the pairing screen on iPad"), chat("b", "Draft release notes for 1.4")];

describe("suggestionsFor", () => {
  test("starting a chat with the typed text is the default row; matching chats follow", () => {
    const result = suggestionsFor("pairing", CHATS.slice(0, 1), true);
    expect(result.defaultDescription).toBe("Start a chat: <match>pairing</match>");
    expect(result.suggestions).toEqual([
      {
        content: "Continue: Fix the pairing screen on iPad",
        description: "Continue <match>Fix the pairing screen on iPad</match> <dim>· cupola</dim>",
      },
    ]);
  });

  test("typed text, titles and projects are escaped as XML", () => {
    const result = suggestionsFor(`a <b> & "c" 'd'`, [chat("x", "<script>&", "R&D <1>")], true);
    expect(result.defaultDescription).toBe(
      "Start a chat: <match>a &lt;b&gt; &amp; &quot;c&quot; &apos;d&apos;</match>",
    );
    expect(result.suggestions[0]!.description).toBe(
      "Continue <match>&lt;script&gt;&amp;</match> <dim>· R&amp;D &lt;1&gt;</dim>",
    );
    expect(escapeOmnibox("plain")).toBe("plain");
  });

  test("an empty prompt says what to type; at most five chats; duplicates once", () => {
    const many = Array.from({ length: 8 }, (_, index) => chat(`c${index}`, `Chat ${index}`));
    const result = suggestionsFor(" ", [...many, chat("dup", "Chat 0")], true);
    expect(result.defaultDescription).toBe("Start a chat: <dim>type what you want the agent to do</dim>");
    expect(result.suggestions.map((row) => row.content)).toEqual(
      [0, 1, 2, 3, 4].map((index) => `Continue: Chat ${index}`),
    );
  });

  test("with nothing paired, the only row says to pair", () => {
    expect(suggestionsFor("hello", CHATS, false)).toEqual({
      defaultDescription: "Pair Cupola with your computer to start chats here",
      suggestions: [],
    });
  });
});

describe("enteredAction", () => {
  const dispositions: ReadonlyArray<Disposition> = ["currentTab", "newForegroundTab", "newBackgroundTab"];

  test.each(dispositions)("typed text starts a chat with exactly that text (%s)", (disposition) => {
    expect(enteredAction("  what is a cupola ", disposition, CHATS, true)).toEqual({
      kind: "start",
      prompt: "what is a cupola",
      disposition,
    });
  });

  test.each(dispositions)("a chosen chat opens that chat (%s)", (disposition) => {
    expect(enteredAction("Continue: Draft release notes for 1.4", disposition, CHATS, true)).toEqual({
      kind: "open",
      path: "index.html#/studio/b",
      disposition,
    });
  });

  test("a Continue row for a chat that is gone starts a chat with the text instead", () => {
    expect(enteredAction("Continue: Gone", "currentTab", CHATS, true)).toEqual({
      kind: "start",
      prompt: "Continue: Gone",
      disposition: "currentTab",
    });
  });

  test("empty input opens Cupola; nothing paired opens the pairing page", () => {
    expect(enteredAction("", "newForegroundTab", CHATS, true)).toEqual({
      kind: "open",
      path: "index.html",
      disposition: "newForegroundTab",
    });
    expect(enteredAction("hello", "newBackgroundTab", CHATS, false)).toEqual({
      kind: "open",
      path: "pair.html",
      disposition: "newBackgroundTab",
    });
  });
});
