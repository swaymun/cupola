// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ProviderHistory from "../src/ProviderHistory.ts";
import { runtimeScript } from "./support/harness.ts";

const item = (index: number) => ({
  turnId: `turn-${Math.floor(index / 100)}`,
  item: { id: `item-${index}`, type: "agentMessage", text: `Reply ${index}` },
  startedAtMs: 1000 + index,
  completedAtMs: 1000 + index,
});

const threads = {
  long: {
    turns: [2, 1, 0].map((index) => ({ id: `turn-${index}`, status: "completed", startedAt: 10 + index, completedAt: 20 + index, durationMs: 1500 })),
    items: Array.from({ length: 250 }, (_, index) => item(index)),
  },
  missing: { turns: [], items: [], fail: true },
  oversized: { turns: [], items: Array.from({ length: 101 }, (_, index) => item(index)), oversized: true },
  repeat: { turns: [], items: [item(0)], repeat: true },
  clocks: {
    turns: [],
    items: [{ turnId: "turn-0", item: { id: "thinking", type: "reasoning" }, startedAtMs: -1, completedAtMs: 20 }],
  },
};

const threadsJson = JSON.stringify(threads);

const withRuntime = <A, E>(
  use: (input: { readonly calls: string; readonly data: string }) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-migrate-runtime-"));
      NodeFs.writeFileSync(NodePath.join(dir, "threads.json"), threadsJson);
      return dir;
    }),
    (dir) => use({ calls: NodePath.join(dir, "calls.log"), data: NodePath.join(dir, "threads.json") }),
    (dir) => Effect.sync(() => NodeFs.rmSync(dir, { recursive: true, force: true })),
  );

const launch = (family: string, data: string, calls?: string) => ({
  command: process.execPath,
  args: [runtimeScript, "--family", family, "--data", data, ...(calls === undefined ? [] : ["--calls", calls])],
  providerStore: "claude:home",
});

const read = Effect.fn("test.read")(function* (
  threadId: string,
  agentFamily: "codex" | "claude" = "claude",
) {
  const history = yield* ProviderHistory.ProviderHistory;
  return yield* history.read({ agentFamily, providerStore: "claude:home", threadId });
});

it.effect("reads a whole history in pages of 100, oldest first, after the handshake", () =>
  withRuntime(({ calls, data }) =>
    Effect.gen(function* () {
      const history = yield* read("long");
      assert.equal(history?.items.length, 250);
      assert.deepEqual(history?.items.map((entry) => entry.item["id"]), threads.long.items.map((entry) => entry.item.id));
      // Whole seconds plus the exact duration, as the host reads a provider turn's clocks.
      assert.deepEqual(history?.turns[0], { id: "turn-2", status: "completed", startedMs: 12_000, completedMs: 13_500 });
      assert.deepEqual(NodeFs.readFileSync(calls, "utf8").trim().split("\n"), [
        "initialize ",
        "initialized ",
        "thread/turns/list long",
        "thread/items/list long",
        "thread/items/list long",
        "thread/items/list long",
      ]);
      // The same runtime serves the next chat: no second start.
      yield* read("long");
      assert.lengthOf(NodeFs.readFileSync(calls, "utf8").match(/^initialize /gm) ?? [], 1);
    }).pipe(Effect.provide(ProviderHistory.layer({ claude: launch("claude", data, calls) }))),
  ),
);

it.effect("refuses what the Rust host refuses", () =>
  withRuntime(({ data }) =>
    Effect.gen(function* () {
      const reason = (threadId: string) =>
        read(threadId).pipe(Effect.flip, Effect.map((error) => error.reason));
      assert.equal(yield* reason("missing"), "Runtime history is unavailable");
      assert.equal(yield* reason("unknown-thread"), "Runtime history is unavailable");
      assert.equal(yield* reason("oversized"), "Oversized history page");
      assert.equal(yield* reason("repeat"), "Invalid history continuation");
      assert.isFalse((yield* read("clocks"))?.items[0]?.clocksValid);
    }).pipe(Effect.provide(ProviderHistory.layer({ claude: launch("claude", data) }))),
  ),
);

it.effect("a chat no runtime serves is not an error; a runtime that is not the provider's is", () =>
  withRuntime(({ data }) =>
    Effect.gen(function* () {
      // No Codex runtime was given: the chat moves from the old database alone.
      assert.isNull(yield* read("long", "codex"));
      const history = yield* ProviderHistory.ProviderHistory;
      // Another provider home's chats are not this runtime's to read.
      assert.isNull(yield* history.read({ agentFamily: "claude", providerStore: "claude:other", threadId: "long" }));
    }).pipe(Effect.provide(ProviderHistory.layer({ claude: launch("claude", data) }))),
  ).pipe(
    Effect.andThen(
      withRuntime(({ data }) =>
        Effect.gen(function* () {
          const wrongBridge = yield* read("long").pipe(Effect.flip);
          assert.equal(wrongBridge.reason, "the runtime is not this provider's Cupola bridge");
        }).pipe(Effect.provide(ProviderHistory.layer({ claude: launch("codex", data) }))),
      ),
    ),
    Effect.andThen(
      Effect.gen(function* () {
        const stopped = yield* read("long").pipe(Effect.flip);
        assert.equal(stopped.reason, "the runtime stopped");
      }).pipe(
        Effect.provide(
          ProviderHistory.layer({ claude: { command: process.execPath, args: ["-e", "process.exit(0)"] } }),
        ),
      ),
    ),
  ),
);

// crates/wonderd/src/history_tests.rs native_turn_timing_reads_provider_clocks
it("nativeTurnTimingReadsProviderClocks", () => {
  const cases: ReadonlyArray<readonly [Record<string, unknown>, readonly [number | null, number | null]]> = [
    [{ startedAt: 100, completedAt: 101, durationMs: 1500 }, [100_000, 101_500]],
    [{ startedAt: 100, completedAt: 160 }, [100_000, 160_000]],
    [{ startedAt: 100, completedAt: null, durationMs: null }, [100_000, null]],
    [{ startedAt: 100, durationMs: 1500 }, [100_000, null]],
    [{ completedAt: 160 }, [null, 160_000]],
    [{ startedAt: 160, completedAt: 100 }, [160_000, null]],
    [{ startedAt: -1, completedAt: "160" }, [null, null]],
    [{ id: "turn" }, [null, null]],
  ];
  for (const [turn, [startedMs, completedMs]] of cases) {
    assert.deepEqual(ProviderHistory.nativeTurnTiming(turn), { startedMs, completedMs }, JSON.stringify(turn));
  }
});
