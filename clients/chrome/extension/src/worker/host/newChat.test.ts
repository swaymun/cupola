import { describe, expect, test } from "bun:test";

import { topLevelChats, type Shell } from "./newChat.ts";

type Thread = Shell["threads"][number];

/** A shell thread in T3's shape (`OrchestrationV2ThreadShell`): only the fields recent chats read. */
function thread(
  id: string,
  title: string,
  updatedAt: string,
  tree: {
    readonly parent?: string;
    readonly root?: string;
    readonly relationship?: "fork" | "subagent";
    readonly sideChat?: boolean;
    readonly delegatedFrom?: string;
    readonly archived?: boolean;
    readonly deleted?: boolean;
    readonly settled?: "settled" | "active" | null;
    readonly snoozedUntil?: string;
  } = {},
): Thread {
  return {
    id,
    projectId: "project-cupola",
    title,
    updatedAt,
    archivedAt: tree.archived === true ? "2026-11-18T09:00:00.000Z" : null,
    deletedAt: tree.deleted === true ? "2026-11-18T09:05:00.000Z" : null,
    settledOverride: tree.settled ?? null,
    snoozedUntil: tree.snoozedUntil ?? null,
    lineage: {
      parentThreadId: tree.parent ?? null,
      relationshipToParent: tree.relationship ?? null,
      rootThreadId: tree.root ?? tree.parent ?? id,
      ...(tree.sideChat === undefined ? {} : { sideChat: tree.sideChat }),
    },
    ...(tree.delegatedFrom === undefined
      ? {}
      : { delegatedFrom: { threadId: tree.delegatedFrom } }),
  } as Thread;
}

const at = (minute: number) => `2026-11-18T10:${String(minute).padStart(2, "0")}:00.000Z`;

/**
 * The owner's new tab of 2026-11-18: two runs whose children (delegated verifiers, a review
 * coordinator subagent and its own subagent) were the latest activity, a side chat, a fork, a task a
 * linked computer delegated here, an archived chat with a live child, and a child whose parent is
 * not in the shell.
 */
const shell: Shell = {
  projects: [{ id: "project-cupola", title: "cupola", workspaceRoot: "/w/cupola", defaultModelSelection: null }],
  threads: [
    thread("release", "Release checklist", at(1)),
    thread("verify-e01", "Verify E-01 Duo simulator display", at(30), { parent: "release", relationship: "subagent" }),
    thread("verify-g03", "Verify G-03 brew upgrade old host", at(25), { parent: "release", relationship: "subagent" }),
    thread("port", "Port the host", at(5)),
    thread("review", "Code review coordinator (Fable 5.2 high)", at(10), { parent: "port", relationship: "subagent" }),
    thread("review-child", "Review shard 1", at(20), { parent: "review", root: "port", relationship: "subagent" }),
    thread("notes", "Meeting notes", at(15)),
    thread("notes-side", "Side question", at(40), { parent: "notes", relationship: "fork", sideChat: true }),
    thread("fork", "Port the host, second try", at(12), { parent: "port", relationship: "fork" }),
    thread("delegated", "Run the linked task", at(45), { delegatedFrom: "remote-parent" }),
    thread("old", "Archived run", at(2), { archived: true }),
    thread("old-child", "Verify archived", at(50), { parent: "old", relationship: "subagent" }),
    thread("done", "Settled run", at(51), { settled: "settled" }),
    thread("done-child", "Verify settled", at(52), { parent: "done", relationship: "subagent" }),
    thread("unsettled", "Reopened run", at(8), { settled: "active" }),
    thread("asleep", "Snoozed run", at(54), { snoozedUntil: "2099-01-01T00:00:00.000Z" }),
    thread("asleep-child", "Verify snoozed", at(58), { parent: "asleep", relationship: "subagent" }),
    thread("woke", "Woken run", at(3), { snoozedUntil: "2026-11-18T09:30:00.000Z" }),
    thread("removed", "Deleted run", at(53), { deleted: true }),
    thread("orphan", "Verify orphan", at(55), { parent: "missing", relationship: "subagent" }),
    thread("cycle-a", "Cycle A", at(56), { parent: "cycle-b", relationship: "subagent" }),
    thread("cycle-b", "Cycle B", at(57), { parent: "cycle-a", relationship: "subagent" }),
    thread("archived-child", "Verify archived child", at(59), { parent: "fork", relationship: "subagent", archived: true }),
  ],
};

describe("recent chats", () => {
  test("children, archived, deleted, settled and snoozed threads are hidden (a snooze that has passed is not); each active parent shows once at its latest activity", () => {
    expect(topLevelChats(shell, "").map((chat) => [chat.thread.id, chat.updatedAt])).toEqual([
      ["notes", at(40)],
      ["release", at(30)],
      ["port", at(20)],
      ["fork", at(12)],
      ["unsettled", at(8)],
      ["woke", at(3)],
    ]);
  });

  test("a search matches active chats a person started, not children or settled threads", () => {
    expect(topLevelChats(shell, "verify").map((chat) => chat.thread.id)).toEqual([]);
    expect(topLevelChats(shell, "settled").map((chat) => chat.thread.id)).toEqual([]);
    expect(topLevelChats(shell, "port host").map((chat) => chat.thread.id)).toEqual(["port", "fork"]);
  });

  test("a shell from before lineage lists every chat", () => {
    const legacy: Shell = {
      projects: shell.projects,
      threads: [
        { id: "a", projectId: "project-cupola", title: "A", updatedAt: at(1), archivedAt: null },
        { id: "b", projectId: "project-cupola", title: "B", updatedAt: at(2), archivedAt: null },
      ],
    };
    expect(topLevelChats(legacy, "").map((chat) => chat.thread.id)).toEqual(["b", "a"]);
  });
});
