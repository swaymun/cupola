import { describe, expect, test } from "bun:test";

import { cupolaUpdateFrom, INSTALL_PATH, INSTALL_TOO_OLD, installCupolaUpdate, installResultFrom, newerVersion, readCupolaUpdate, UPDATE_PATH } from "./update.ts";

describe("Cupola's own update, as the computer says", () => {
  test("a newer release names both versions and the command to run on the computer", () => {
    // A computer from before Install update says nothing of installing: the command only.
    expect(cupolaUpdateFrom({ status: 200, json: { version: "0.9.0", latestVersion: "0.9.1", available: true, command: "cupola update" } })).toEqual({
      state: "available",
      version: "0.9.0",
      latestVersion: "0.9.1",
      command: "cupola update",
      canInstall: false,
    });
  });

  test("up to date, or a feed the computer could not read, is the current version only", () => {
    expect(cupolaUpdateFrom({ status: 200, json: { version: "0.9.1", latestVersion: "0.9.1", available: false, command: "cupola update" } })).toEqual({
      state: "current",
      version: "0.9.1",
      latestVersion: "0.9.1",
    });
    expect(cupolaUpdateFrom({ status: 200, json: { version: "0.9.1", latestVersion: null, available: false } })).toEqual({
      state: "current",
      version: "0.9.1",
      latestVersion: null,
    });
  });

  test("a computer without the route, or an answer that makes no sense, shows nothing", () => {
    expect(cupolaUpdateFrom({ status: 404, json: null })).toEqual({ state: "unknown" });
    expect(cupolaUpdateFrom({ status: 200, json: { version: "<script>" } })).toEqual({ state: "unknown" });
    // "available" with no newer version is not an update.
    expect(cupolaUpdateFrom({ status: 200, json: { version: "0.9.1", latestVersion: "0.9.1", available: true } })).toEqual({
      state: "current",
      version: "0.9.1",
      latestVersion: "0.9.1",
    });
    // A missing command is the supported one.
    expect(cupolaUpdateFrom({ status: 200, json: { version: "0.9.0", latestVersion: "1.0.0", available: true } })).toMatchObject({ command: "cupola update" });
  });

  // The owner's capture (2026-11-20): "Cupola 1.0.259 is available. This computer runs Cupola 0.1.0".
  test("an older or equal release is never offered, whatever the computer says", () => {
    expect(cupolaUpdateFrom({ status: 200, json: { version: "2.0.6", latestVersion: "1.0.259", available: true, command: "cupola update" } })).toEqual({
      state: "current",
      version: "2.0.6",
      latestVersion: "1.0.259",
    });
    expect(cupolaUpdateFrom({ status: 200, json: { version: "2.0.6", latestVersion: "1.0.259", available: false } })).toEqual({
      state: "current",
      version: "2.0.6",
      latestVersion: "1.0.259",
    });
    expect(cupolaUpdateFrom({ status: 200, json: { version: "2.0.10", latestVersion: "2.0.9", available: true } }).state).toBe("current");
    expect(cupolaUpdateFrom({ status: 200, json: { version: "2.0.9", latestVersion: "2.0.10", available: true } }).state).toBe("available");
    expect(cupolaUpdateFrom({ status: 200, json: { version: "1.0.259", latestVersion: "2.0.6", available: true } }).state).toBe("available");
  });

  test("versions order as the computer orders them", () => {
    expect(newerVersion("1.2.10", "1.2.9")).toBe(true);
    expect(newerVersion("1.0.0", "1.0.0-rc.1")).toBe(true);
    expect(newerVersion("1.0.1", "1.0")).toBe(true);
    expect(newerVersion("1.0.0", "1.0.0+build.2")).toBe(false);
    expect(newerVersion("0.9.0", "0.10.0")).toBe(false);
    expect(newerVersion("1.0.0-rc.1", "1.0.0")).toBe(false);
    expect(newerVersion("2.0.6", "2.0.6")).toBe(false);
  });

  test("a computer running Cupola from source is a development build: no version, no offer", () => {
    expect(
      cupolaUpdateFrom({ status: 200, json: { version: "0.1.0", latestVersion: null, available: false, command: "cupola update", development: true } }),
    ).toEqual({ state: "development" });
    // Even one that named a release: it is not a release itself.
    expect(cupolaUpdateFrom({ status: 200, json: { version: "0.1.0", latestVersion: "1.0.259", available: true, development: true } })).toEqual({
      state: "development",
    });
  });

  test("asks the computer's update path", async () => {
    const asked: Array<string> = [];
    await readCupolaUpdate(async (method, path) => {
      asked.push(`${method} ${path}`);
      return { status: 404, json: null };
    });
    expect(asked).toEqual([`GET ${UPDATE_PATH}`]);
  });
});

describe("Install update, as the computer says", () => {
  const progress = { step: "downloading", from: "2.0.6", to: "2.0.7", pid: 12, at: 1 };

  test("a computer that installs itself names its notes and the update on its way", () => {
    const answer = { version: "2.0.6", latestVersion: "2.0.7", available: true, command: "cupola update", notes: "https://example.com/n", canInstall: true, progress };
    expect(cupolaUpdateFrom({ status: 200, json: answer })).toEqual({
      state: "available",
      version: "2.0.6",
      latestVersion: "2.0.7",
      command: "cupola update",
      canInstall: true,
      notes: "https://example.com/n",
      install: { step: "downloading", from: "2.0.6", to: "2.0.7" },
    });
  });

  test("notes that are not HTTPS (or loopback HTTP) are not linked; a progress that makes no sense is not shown", () => {
    const answer = { version: "2.0.6", latestVersion: "2.0.7", available: true, notes: "javascript:alert(1)", canInstall: true, progress: { step: "sideways", from: "2.0.6" } };
    const update = cupolaUpdateFrom({ status: 200, json: answer });
    expect(update).not.toHaveProperty("notes");
    expect(update).not.toHaveProperty("install");
    expect(cupolaUpdateFrom({ status: 200, json: { ...answer, notes: "http://example.com/n" } })).not.toHaveProperty("notes");
  });

  test("after the restart the computer is current, and says how the update ended", () => {
    const done = { step: "done", from: "2.0.6", to: "2.0.7", at: 2 };
    expect(cupolaUpdateFrom({ status: 200, json: { version: "2.0.7", latestVersion: "2.0.7", available: false, canInstall: true, progress: done } })).toEqual({
      state: "current",
      version: "2.0.7",
      latestVersion: "2.0.7",
      install: { step: "done", from: "2.0.6", to: "2.0.7" },
    });
    const failed = { step: "failed", from: "2.0.6", reason: "The download did not match its published SHA-256, so nothing changed.", rolledBack: false, at: 3 };
    expect(cupolaUpdateFrom({ status: 200, json: { version: "2.0.6", latestVersion: "2.0.7", available: true, canInstall: true, progress: failed } })).toMatchObject({
      install: { step: "failed", from: "2.0.6", reason: failed.reason },
    });
  });

  test("the computer's answer to Install update: started, its own refusal, or a computer from before it", async () => {
    expect(installResultFrom({ status: 202, json: { progress: { step: "starting", from: "2.0.6", at: 1 } } })).toEqual({ ok: true, install: { step: "starting", from: "2.0.6" } });
    expect(installResultFrom({ status: 409, json: "Cupola is already updating on this computer." })).toEqual({ ok: false, reason: "Cupola is already updating on this computer." });
    expect(installResultFrom({ status: 404, json: null })).toEqual({ ok: false, reason: INSTALL_TOO_OLD });
    const asked: Array<string> = [];
    await installCupolaUpdate(async (method, path) => {
      asked.push(`${method} ${path}`);
      return { status: 404, json: null };
    });
    expect(asked).toEqual([`POST ${INSTALL_PATH}`]);
  });
});
