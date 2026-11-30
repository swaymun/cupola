import { describe, expect, test } from "bun:test";

import { isOwnPage, parseControlRequest } from "./control.ts";

const ID = "opdmahlgoaegonlapbkioboiecjngegb";
describe("who may use the control interface", () => {
  test("only this extension's own pages", () => {
    expect(isOwnPage({ id: ID, origin: `chrome-extension://${ID}`, url: `chrome-extension://${ID}/newtab.html` }, ID)).toBe(true);
    expect(isOwnPage({ id: ID, url: `chrome-extension://${ID}/pair.html` }, ID)).toBe(true);
    // A content script or web page in a tab reports the page's origin; another extension its own id.
    expect(isOwnPage({ id: ID, origin: "https://example.com", url: "https://example.com/" }, ID)).toBe(false);
    expect(isOwnPage({ id: "another", origin: "chrome-extension://another" }, ID)).toBe(false);
    expect(isOwnPage({ id: ID, url: `chrome-extension://${ID}x/page.html` }, ID)).toBe(false);
  });

  test("a pairing message names another computer only by a key the worker made (it goes into storage names)", () => {
    const key = "computer-0123456789ab";
    expect(parseControlRequest({ t: "cupola.pair.status", computer: key })).toEqual({ t: "cupola.pair.status", computer: key });
    expect(parseControlRequest({ t: "cupola.pair.local", port: 3790, computer: key })).toEqual({ t: "cupola.pair.local", port: 3790, computer: key });
    expect(parseControlRequest({ t: "cupola.pair.start", link: "https://h/pair#x", computer: key })).toEqual({
      t: "cupola.pair.start",
      link: "https://h/pair#x",
      computer: key,
    });
    for (const computer of ["this-computer", "computer-0123", "computer-0123456789ab/../x", "", 7, null]) {
      expect(parseControlRequest({ t: "cupola.pair.status", computer })).toBeUndefined();
    }
    // Only the pairing messages take a computer; the list and add take nothing.
    expect(parseControlRequest({ t: "cupola.computers.list" })).toEqual({ t: "cupola.computers.list" });
    expect(parseControlRequest({ t: "cupola.computers.add", computer: key })).toEqual({ t: "cupola.computers.add" });
  });

  test("malformed messages are not control requests", () => {
    expect(parseControlRequest({ t: "cupola.chat.start", prompt: 3 })).toBeUndefined();
    expect(parseControlRequest({ t: "cupola.chats.recent", query: "x" })).toBeUndefined();
    expect(parseControlRequest("cupola.chat.start")).toBeUndefined();
    // Only web addresses open beside a chat; any other scheme is not a control message.
    expect(parseControlRequest({ t: "cupola.tab.openBeside", url: "https://example.com/a" })).toEqual({
      t: "cupola.tab.openBeside",
      url: "https://example.com/a",
    });
    for (const url of ["javascript:alert(1)", "chrome://settings", "file:///etc/hosts", "mailto:a@b.example", "not a url"]) {
      expect(parseControlRequest({ t: "cupola.tab.openBeside", url })).toBeUndefined();
    }
    expect(parseControlRequest({ t: "cupola.chat.start", prompt: "hi", extra: 1 })).toEqual({
      t: "cupola.chat.start",
      prompt: "hi",
    });
    // The new tab's choice is carried field by field; a partial or empty one is refused whole.
    const choice = { projectId: "p", instanceId: "claude", model: "claude:haiku", runtimeMode: "auto" };
    expect(parseControlRequest({ t: "cupola.chat.start", prompt: "hi", choice: { ...choice, extra: 1 } })).toEqual({
      t: "cupola.chat.start",
      prompt: "hi",
      choice,
    });
    expect(parseControlRequest({ t: "cupola.chat.start", prompt: "hi", choice: { ...choice, model: "" } })).toBeUndefined();
    expect(parseControlRequest({ t: "cupola.chat.start", prompt: "hi", choice: { projectId: "p" } })).toBeUndefined();
    expect(parseControlRequest({ t: "cupola.chat.start", prompt: "hi", choice: "claude" })).toBeUndefined();
    // The model's options (the effort column) travel as id and value pairs, nothing more.
    const options = [{ id: "effort", value: "high" }, { id: "fastMode", value: true }];
    expect(
      parseControlRequest({ t: "cupola.chat.start", prompt: "hi", choice: { ...choice, options: options.map((o) => ({ ...o, x: 1 })) } }),
    ).toEqual({ t: "cupola.chat.start", prompt: "hi", choice: { ...choice, options } });
    for (const bad of [
      "high",
      [{ id: "effort" }],
      [{ id: "", value: "high" }],
      [{ id: "effort", value: "" }],
      [{ id: "effort", value: 3 }],
      Array.from({ length: 17 }, (_, i) => ({ id: `o${i}`, value: true })),
    ]) {
      expect(parseControlRequest({ t: "cupola.chat.start", prompt: "hi", choice: { ...choice, options: bad } })).toBeUndefined();
    }
  });

  test("a computer view call reaches only the computer-view routes, each with its own method", () => {
    const id = "3f2c9a10-1b2c-4d5e-8f90-123456789abc";
    const allowed: Array<["GET" | "POST" | "DELETE", string]> = [
      ["POST", "/api/v1/computer/sessions"],
      ["GET", `/api/v1/computer/sessions/${id}?generation=1`],
      ["DELETE", `/api/v1/computer/sessions/${id}?generation=2`],
      ["POST", `/api/v1/computer/sessions/${id}/signaling`],
      ["POST", `/api/v1/computer/sessions/${id}/signaling/answer`],
      ["POST", `/api/v1/computer/sessions/${id}/signaling/candidate`],
      ["POST", `/api/v1/computer/sessions/${id}/signaling/close`],
      ["POST", `/api/v1/computer/sessions/${id}/control/acquire`],
      ["POST", `/api/v1/computer/sessions/${id}/control/heartbeat`],
      ["POST", `/api/v1/computer/sessions/${id}/control/input`],
      ["POST", `/api/v1/computer/sessions/${id}/control/release`],
    ];
    for (const [method, path] of allowed) {
      expect(parseControlRequest({ t: "cupola.computer.session", method, path, body: { generation: 1 } })).toEqual({
        t: "cupola.computer.session",
        method,
        path,
        body: { generation: 1 },
      });
    }
    const refused: Array<[unknown, unknown]> = [
      // Other host routes, even ones a paired device may call.
      ["GET", "/api/v1/host/status"],
      ["POST", "/api/v1/computer/dock/open"],
      ["POST", `/api/v1/computer/sessions/${id}/control/resume`],
      ["POST", "/api/v1/computer/takeover-requests/x/decline"],
      // A path that climbs out, carries another query or names no session.
      ["GET", `/api/v1/computer/sessions/../../host/status`],
      ["GET", `/api/v1/computer/sessions/${id}?generation=1&x=2`],
      ["POST", `/api/v1/computer/sessions/${id}/signaling/answer/extra`],
      ["GET", "http://127.0.0.1:3777/api/v1/computer/sessions"],
      // The wrong method for the route, or no method.
      ["GET", "/api/v1/computer/sessions"],
      ["POST", `/api/v1/computer/sessions/${id}?generation=1`],
      ["DELETE", `/api/v1/computer/sessions/${id}/signaling`],
      ["PUT", "/api/v1/computer/sessions"],
      [undefined, "/api/v1/computer/sessions"],
    ];
    for (const [method, path] of refused) {
      expect(parseControlRequest({ t: "cupola.computer.session", method, path })).toBeUndefined();
    }
    // The body is one JSON object or nothing.
    for (const body of ["text", [1], null, 3]) {
      expect(parseControlRequest({ t: "cupola.computer.session", method: "POST", path: "/api/v1/computer/sessions", body })).toBeUndefined();
    }
  });
});
