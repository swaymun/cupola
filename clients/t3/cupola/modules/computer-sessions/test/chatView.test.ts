/**
 * The computer view opened from a chat (FIX-HOST-LIVE): chats are T3's threads, so the phone's
 * `conversationId` is a thread id in `orchestration_v2_projection_threads`. The Rust host allowed a
 * chat of an included Project (`computer_conversation_allowed`); the port allowed only the host view,
 * so every chat's view was refused with 404 and the phone said "could not open computer view".
 */
import { ComputerSessions } from "@cupola/store";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { type Fixture, fixture } from "./support.ts";
import { openView } from "./supportSupervisor.ts";

const fixtures: Array<Fixture> = [];
afterEach(async () => {
  for (const fx of fixtures.splice(0)) await fx.close();
});

/** T3's thread table, as far as the check reads it, with one live and one deleted chat. */
async function withChats(): Promise<Fixture> {
  const fx = await fixture();
  fixtures.push(fx);
  await fx.run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at) VALUES ('thread-live', NULL)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at) VALUES ('thread-gone', '2026-11-18T00:00:00.000Z')`;
    }),
  );
  return fx;
}

describe("the computer view of a chat", () => {
  it("is allowed for the host view and a chat on this host, not a deleted or unknown one", { timeout: 20_000 }, async () => {
    const fx = await withChats();
    const allowed = (id: string) => fx.run(fx.state.conversationAllowed(id));
    assert.isTrue(await allowed(ComputerSessions.HOST_VIEW_CONVERSATION_ID));
    assert.isTrue(await allowed("thread-live"));
    assert.isFalse(await allowed("thread-gone"));
    assert.isFalse(await allowed("thread-unknown"));
  });

  it("opening it from a chat reaches the view's own checks instead of 404", { timeout: 20_000 }, async () => {
    const fx = await withChats();
    await fx.run(fx.state.devices.upsertOwnerDevice("phone", "Phone", "{}", "now"));
    const gone = await openView(fx, "phone", "from-deleted", { conversationId: "thread-gone" });
    assert.strictEqual(gone.status, 404);
    const live = await openView(fx, "phone", "from-chat", { conversationId: "thread-live" });
    // Computer viewing is off in this fixture: the chat's opening gets past the chat check to the
    // view's own answer (an unavailable view), as the host view's does.
    assert.notStrictEqual(live.status, 404, JSON.stringify(live));
    assert.isTrue(live.status < 300, JSON.stringify(live));
    assert.strictEqual((live.json as { conversationId?: unknown } | null)?.conversationId, "thread-live");
  });

  it("a host without T3's thread table refuses a chat, as before", { timeout: 20_000 }, async () => {
    const fx = await fixture();
    fixtures.push(fx);
    assert.isTrue(await fx.run(fx.state.conversationAllowed(ComputerSessions.HOST_VIEW_CONVERSATION_ID)));
    assert.isFalse(await fx.run(fx.state.conversationAllowed("thread-live")));
  });
});
