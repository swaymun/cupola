import { describe, expect, test } from "bun:test";

import {
  IMPORT_NOT_ANSWERING,
  IMPORT_NOT_SERVED,
  readT3Import,
  startT3Import,
  T3_IMPORT_PATH,
  t3ImportFrom,
  UPGRADE_PATH,
  upgradeFrom,
} from "./upgrade.ts";

describe("moving the previous host's chats", () => {
  test("a running move shows its counts, never more done than there are", () => {
    expect(upgradeFrom({ status: 200, json: { state: "running", done: 412, total: 1280 } })).toEqual({
      state: "running",
      done: 412,
      total: 1280,
    });
    expect(upgradeFrom({ status: 200, json: { state: "running", done: 13, total: 12 } })).toEqual({
      state: "running",
      done: 12,
      total: 12,
    });
    // Counts the host does not know yet (or nonsense ones) show the move without numbers.
    expect(upgradeFrom({ status: 200, json: { state: "running", done: 0, total: 0 } })).toEqual({ state: "running" });
    expect(upgradeFrom({ status: 200, json: { state: "running", done: "4", total: -1 } })).toEqual({ state: "running" });
  });

  test("a host without the route, nothing to move, or an answer that makes no sense shows nothing", () => {
    expect(upgradeFrom({ status: 404, json: null })).toEqual({ state: "none" });
    expect(upgradeFrom({ status: 200, json: { state: "none", done: 0, total: 0 } })).toEqual({ state: "none" });
    expect(upgradeFrom({ status: 200, json: { state: "dancing" } })).toEqual({ state: "none" });
    expect(upgradeFrom({ status: 200, json: "running" })).toEqual({ state: "none" });
    expect(upgradeFrom({ status: 200, json: { state: "done" } })).toEqual({ state: "done" });
  });

  test("a failed move keeps the host's sentence, or says it will try again", () => {
    expect(upgradeFrom({ status: 200, json: { state: "failed", reason: "The disk is full." } })).toEqual({
      state: "failed",
      reason: "The disk is full.",
    });
    expect(upgradeFrom({ status: 200, json: { state: "failed" } })).toMatchObject({ state: "failed" });
  });
});

describe("importing chats from T3 Code", () => {
  test("a host that does not serve the import says so, and is never told to start one it cannot", () => {
    expect(t3ImportFrom({ status: 404, json: null })).toEqual({ state: "unavailable", reason: IMPORT_NOT_SERVED });
  });

  test("each state the host reports", () => {
    expect(t3ImportFrom({ status: 200, json: { state: "ready" } })).toEqual({ state: "ready" });
    expect(t3ImportFrom({ status: 200, json: { state: "ready", newChats: 6, runningChats: 1 } })).toEqual({
      state: "ready",
      newChats: 6,
    });
    // Chats brought before that have new messages there are offered beside the new ones, or alone.
    expect(t3ImportFrom({ status: 200, json: { state: "ready", newChats: 6, updatedChats: 3, runningChats: 0 } })).toEqual({
      state: "ready",
      newChats: 6,
      updatedChats: 3,
    });
    expect(t3ImportFrom({ status: 200, json: { state: "ready", newChats: 0, updatedChats: 3, runningChats: 0 } })).toEqual({
      state: "ready",
      updatedChats: 3,
    });
    expect(t3ImportFrom({ status: 200, json: { state: "done", imported: 0, updated: 3, skipped: 0 } })).toEqual({
      state: "done",
      imported: 0,
      updated: 3,
      skipped: 0,
    });
    expect(t3ImportFrom({ status: 200, json: { state: "unavailable", reason: "No T3 Code chats in ~/.t3." } })).toEqual({
      state: "unavailable",
      reason: "No T3 Code chats in ~/.t3.",
    });
    expect(t3ImportFrom({ status: 202, json: { state: "running", done: 3, total: 40 } })).toEqual({
      state: "running",
      done: 3,
      total: 40,
    });
    expect(t3ImportFrom({ status: 200, json: { state: "done", imported: 37, skipped: 3 } })).toEqual({
      state: "done",
      imported: 37,
      skipped: 3,
    });
    expect(t3ImportFrom({ status: 200, json: { state: "failed", reason: "~/.t3 could not be read.", imported: 2 } })).toEqual({
      state: "failed",
      reason: "~/.t3 could not be read.",
      imported: 2,
    });
  });

  test("a refusal shows the host's sentence; anything unreadable asks to try again", () => {
    expect(t3ImportFrom({ status: 409, json: "An import is already running." })).toEqual({
      state: "failed",
      reason: "An import is already running.",
    });
    expect(t3ImportFrom({ status: 500, json: null })).toEqual({ state: "failed", reason: IMPORT_NOT_ANSWERING });
    expect(t3ImportFrom({ status: 200, json: { state: "later" } })).toEqual({ state: "failed", reason: IMPORT_NOT_ANSWERING });
  });

  test("the calls are a GET and a POST on the one path", async () => {
    const asked: Array<string> = [];
    const request = async (method: string, path: string, body?: unknown) => {
      asked.push(`${method} ${path} ${JSON.stringify(body)}`);
      return { status: 202, json: { state: "running" } };
    };
    expect(await readT3Import(request)).toEqual({ state: "running" });
    expect(await startT3Import(request)).toEqual({ state: "running" });
    expect(asked).toEqual([`GET ${T3_IMPORT_PATH} undefined`, `POST ${T3_IMPORT_PATH} {}`]);
    expect(UPGRADE_PATH).toBe("/api/v1/upgrade");
  });
});
