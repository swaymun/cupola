/**
 * Not Rust tests: the mapping from T3's thread shell to push intents (`shell.ts`) has no Rust
 * counterpart. The Rust host made these intents with triggers on its chat journal; the expected
 * kinds and words here are the ones those triggers and `push_preview` produced.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { applyShellPushes, directorySources } from "../src/index.ts";
import { HOST_VIEW_CONVERSATION_ID, makeDelivery, PushSources } from "../src/delivery.ts";
import { readShellThread, type Seen, ShellDirectory, type ShellPush, shellTransition } from "../src/shell.ts";
import { layerFetch } from "../src/transport.ts";
import { claimNext, fixture } from "./helpers.ts";

/** A thread shell as T3 writes it on the wire, with the fields push reads. */
const shell = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "thread-1",
  projectId: "project-1",
  title: "Todo app",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
  latestRunId: "run-1",
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  pendingBackgroundTasks: [],
  ...fields,
});
const updated = (fields: Record<string, unknown>) => ({ kind: "thread.updated", sequence: 1, location: "active", thread: shell(fields) });
const snapshot = (...threads: ReadonlyArray<Record<string, unknown>>) => ({
  kind: "snapshot",
  snapshot: { schemaVersion: 1, snapshotSequence: 1, projects: [], threads, archivedThreads: [] },
});
const assistant = (text: string) => ({ id: "message-1", role: "assistant", text, updatedAt: "2026-11-17T00:00:00.000Z" });
const request = (id: string, kind: string, blocking?: boolean) => ({
  id,
  kind,
  createdAt: "2026-11-17T00:00:00.000Z",
  ...(blocking === undefined ? {} : { blocking }),
});

/** Feeds the sightings in order and returns the pushes of each. */
const sightings = (...threads: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<ReadonlyArray<ShellPush>> => {
  let seen: Seen | undefined;
  return threads.map((fields) => {
    const step = shellTransition(seen, Option.getOrThrow(readShellThread(shell(fields))));
    seen = step.seen;
    return step.pushes;
  });
};
const keys = (pushes: ReadonlyArray<ShellPush>) => pushes.map((push) => `${push._tag} ${push.sourceKey}`);

describe("T3 thread shell to push intents (not Rust tests)", () => {
  it("the first sighting never notifies, whatever state the thread is in", () => {
    for (const fields of [
      { status: "completed", latestVisibleMessage: assistant("Done.") },
      { status: "failed" },
      { status: "running", pendingRuntimeRequest: request("r1", "command") },
    ]) {
      assert.deepStrictEqual(sightings(fields), [[]]);
    }
  });

  it("a finished run is `completed`, once, with the reply it ended on", () => {
    const [first, started, finished, again] = sightings(
      { status: "idle", latestRunId: null },
      { status: "running" },
      { status: "completed", latestVisibleMessage: assistant("All tests pass.") },
      { status: "completed", latestVisibleMessage: assistant("All tests pass.") },
    );
    assert.deepStrictEqual([first, started, again], [[], [], []]);
    assert.deepStrictEqual(finished, [
      {
        _tag: "Enqueue",
        sourceKey: "t3:thread-1:run-1:completed",
        conversationId: "thread-1",
        kind: "completed",
        body: Option.some("All tests pass."),
      },
    ]);
  });

  it("a run that started and ended between two sightings still notifies", () => {
    const [, finished] = sightings(
      { status: "completed", latestRunId: "run-1" },
      { status: "completed", latestRunId: "run-2", latestVisibleMessage: { ...assistant("x"), role: "user" } },
    );
    assert.deepStrictEqual(finished, [
      { _tag: "Enqueue", sourceKey: "t3:thread-1:run-2:completed", conversationId: "thread-1", kind: "completed", body: Option.none() },
    ]);
  });

  it("a failed run asks for attention; one the owner stopped says nothing", () => {
    const [, failed] = sightings({ status: "running" }, { status: "failed" });
    assert.deepStrictEqual(failed, [
      { _tag: "Enqueue", sourceKey: "t3:thread-1:run-1:failed", conversationId: "thread-1", kind: "attention", body: Option.none() },
    ]);
    for (const status of ["interrupted", "cancelled", "rolled_back"]) {
      assert.deepStrictEqual(sightings({ status: "running" }, { status })[1], [], status);
    }
  });

  it("a blocking approval or question asks for attention, and is withdrawn when it is gone", () => {
    const [, asked, same, answered] = sightings(
      { status: "running" },
      { status: "waiting", pendingRuntimeRequest: request("r1", "command") },
      { status: "waiting", pendingRuntimeRequest: request("r1", "command") },
      { status: "running" },
    );
    assert.deepStrictEqual(asked, [
      { _tag: "Enqueue", sourceKey: "t3:thread-1:approval:r1", conversationId: "thread-1", kind: "attention", body: Option.none() },
    ]);
    assert.deepStrictEqual(same, []);
    assert.deepStrictEqual(answered, [{ _tag: "Withdraw", sourceKey: "t3:thread-1:approval:r1" }]);
    const [, question, next] = sightings(
      { status: "running" },
      { status: "waiting", pendingRuntimeRequest: request("q1", "user_input") },
      { status: "waiting", pendingRuntimeRequest: request("r2", "file-change") },
    );
    assert.deepStrictEqual(keys(question!), ["Enqueue t3:thread-1:question:q1"]);
    assert.deepStrictEqual(keys(next!), ["Withdraw t3:thread-1:question:q1", "Enqueue t3:thread-1:approval:r2"]);
  });

  it("a question the run works past, and a request that is not the owner's to answer, say nothing", () => {
    for (const pending of [request("q1", "user_input", false), request("t1", "dynamic_tool_call"), request("a1", "auth_refresh")]) {
      assert.deepStrictEqual(sightings({ status: "running" }, { status: "running", pendingRuntimeRequest: pending })[1], []);
    }
  });

  it("a reply notifies after the background work it started, not before", () => {
    const task = { id: "task-1", kind: "command" };
    const [, held, progress, done] = sightings(
      { status: "running" },
      { status: "completed", pendingBackgroundTasks: [task], latestVisibleMessage: assistant("The server is up.") },
      // A progress line woke it and it answered; the command still runs.
      { status: "completed", latestRunId: "run-2", latestRunBackgroundWake: true, pendingBackgroundTasks: [task] },
      // The command ended and woke it for its final reply.
      { status: "completed", latestRunId: "run-3", latestVisibleMessage: assistant("The server stopped.") },
    );
    assert.deepStrictEqual([held, progress], [[], []]);
    assert.deepStrictEqual(keys(done!), ["Enqueue t3:thread-1:run-3:completed"]);
    // The work ends without waking the thread: the reply it held notifies then.
    const [, , released] = sightings(
      { status: "running" },
      { status: "completed", pendingBackgroundTasks: [task], latestVisibleMessage: assistant("Started.") },
      { status: "completed", latestVisibleMessage: assistant("Started.") },
    );
    assert.deepStrictEqual(keys(released!), ["Enqueue t3:thread-1:run-1:completed"]);
  });

  it("a subagent's thread and a side chat never notify", () => {
    for (const lineage of [
      { parentThreadId: "thread-0", relationshipToParent: "subagent", rootThreadId: "thread-0" },
      { parentThreadId: "thread-0", relationshipToParent: "fork", rootThreadId: "thread-0", sideChat: true },
    ]) {
      const [, finished] = sightings(
        { status: "running", lineage },
        { status: "completed", lineage, pendingRuntimeRequest: request("r1", "command") },
      );
      assert.deepStrictEqual(finished, []);
    }
  });

  it("the stream: a snapshot records, updates notify, and a snapshot after a reconnect catches up", () => {
    const directory = new ShellDirectory();
    assert.deepStrictEqual(directory.apply({ kind: "synchronized" }), []);
    assert.deepStrictEqual(directory.apply(snapshot(shell({ status: "running" }), shell({ id: "thread-2", title: "Other" }))), []);
    assert.deepStrictEqual(directory.title("thread-2"), Option.some("Other"));
    assert.deepStrictEqual(
      keys(directory.apply(updated({ status: "completed", latestVisibleMessage: assistant("Done.") }))),
      ["Enqueue t3:thread-1:run-1:completed"],
    );
    assert.deepStrictEqual(directory.reply("external:t3:thread-1:run-1:completed"), Option.some("Done."));
    // An archived thread's change is recorded and never notifies.
    assert.deepStrictEqual(
      directory.apply({ kind: "thread.updated", sequence: 2, location: "archive", thread: shell({ status: "failed", latestRunId: "run-9" }) }),
      [],
    );
    // The connection dropped while thread-2 ran and finished.
    assert.deepStrictEqual(
      keys(directory.apply(snapshot(shell({ id: "thread-2", title: "Other", status: "completed", latestRunId: "run-5" })))),
      ["Enqueue t3:thread-2:run-5:completed"],
    );
    directory.apply({ kind: "thread.removed", sequence: 3, location: "active", threadId: "thread-2" });
    assert.deepStrictEqual(directory.title("thread-2"), Option.none());
    assert.deepStrictEqual(directory.apply({ kind: "thread.updated", thread: "not a thread" }), []);
  });

  it("what is queued reaches the phone in the Rust host's words", async () => {
    const made = await fixture();
    try {
      const directory = new ShellDirectory();
      const delivery = await made.host.run(
        makeDelivery.pipe(Effect.provide(layerFetch), Effect.provideService(PushSources, directorySources(directory))),
      );
      await made.host.run(made.store.registerPush("owner", "local", "https://push.invalid", "local-secret"));
      const feed = (item: unknown) => made.host.run(applyShellPushes(made.store, directory.apply(item)));
      const preview = async () => {
        await made.host.run(made.store.distributePush);
        const claimed = await claimNext(made);
        const found = Option.getOrThrow(await made.host.run(delivery.deliveryPreview(claimed)));
        await made.host.run(made.store.finishPushClaim(claimed, "cancelled"));
        return { kind: claimed.kind, conversationId: found.conversationId, title: found.title, body: found.body };
      };
      await feed(snapshot(shell({ status: "running" })));
      await feed(updated({ status: "waiting", pendingRuntimeRequest: request("r1", "command") }));
      assert.deepStrictEqual(await preview(), {
        kind: "attention",
        conversationId: "thread-1",
        title: "Todo app · Approval requested",
        body: "Open Cupola to review this request.",
      });
      await feed(updated({ status: "completed", latestVisibleMessage: assistant("**Done.** See `todo.ts`.") }));
      assert.deepStrictEqual(await preview(), {
        kind: "completed",
        conversationId: "thread-1",
        title: "Todo app",
        body: "Done. See todo.ts.",
      });
      await feed(updated({ status: "running", latestRunId: "run-2" }));
      await feed(updated({ status: "failed", latestRunId: "run-2" }));
      assert.deepStrictEqual(await preview(), {
        kind: "attention",
        conversationId: "thread-1",
        title: "Todo app · Needs attention",
        body: "This task could not finish. Open Cupola to review it.",
      });
      // An approval answered before it was sent is not sent.
      await feed(updated({ status: "waiting", latestRunId: "run-3", pendingRuntimeRequest: request("r2", "permission") }));
      await made.host.run(made.store.distributePush);
      await feed(updated({ status: "running", latestRunId: "run-3" }));
      const outbox = await made.rows<{ readonly state: string }>(
        "SELECT o.state FROM cupola_push_outbox o JOIN cupola_push_intents i ON i.id=o.intent_id WHERE i.source_key='external:t3:thread-1:approval:r2'",
      );
      assert.deepStrictEqual(outbox, [{ state: "cancelled" }]);
    } finally {
      await made.host.close();
    }
  });

  it("a computer alert is sent with the Mac dialog count group mac-dialogs keeps, and none once it is zero", async () => {
    const made = await fixture();
    try {
      const macDialogs = { count: () => 1 };
      const delivery = await made.host.run(
        makeDelivery.pipe(
          Effect.provide(layerFetch),
          Effect.provideService(PushSources, directorySources(new ShellDirectory(), macDialogs)),
        ),
      );
      await made.host.run(made.store.registerPush("owner", "local", "https://push.invalid", "local-secret"));
      const alert = async (key: string) => {
        await made.host.run(made.store.enqueueExternalPush(key, "thread-1", "attention", Option.none()));
        await made.host.run(made.store.distributePush);
        const claimed = await claimNext(made);
        const found = await made.host.run(delivery.deliveryPreview(claimed));
        await made.host.run(made.store.finishPushClaim(claimed, "cancelled"));
        return Option.map(found, (preview) => ({ conversationId: preview.conversationId, body: preview.body }));
      };
      assert.deepStrictEqual(
        await alert("mac-permission:computer:5b0c2a52-4f0e-4b8e-9a43-0d6c0c4b1d11"),
        Option.some({ conversationId: HOST_VIEW_CONVERSATION_ID, body: "1 dialog waiting" }),
      );
      // The dialog closed before the alert went out: it is not sent.
      macDialogs.count = () => 0;
      assert.deepStrictEqual(await alert("mac-permission:computer:9e7d1f40-2b6a-4c61-8f0e-6a1b2c3d4e5f"), Option.none());
    } finally {
      await made.host.close();
    }
  });
});
