/**
 * crates/wonder-store/src/voice.rs `mod tests`. Each test carries its Rust name. The Rust tests open
 * a store file in a scratch directory and never reopen it; an in-memory store is the same here.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  defaultVoiceSettings,
  VOICE_SESSION_LIMIT_DEFAULT_MINUTES,
  VOICE_SESSION_LIMIT_MAX_MINUTES,
  type VoiceSettings,
  VoiceStore,
  type VoiceTranscriptEntry,
  type VoiceUsageEvent,
} from "../src/Voice.ts";
import { layerMemory } from "../src/testing.ts";
import { count } from "./helpers.ts";

const event = (id: string, cost: number): VoiceUsageEvent => ({
  source: "response",
  id,
  costMicrodollars: cost,
});

type Step =
  | { readonly kind: "Report"; readonly seconds: number; readonly events: ReadonlyArray<readonly [string, number]> }
  | { readonly kind: "Mint" }
  | { readonly kind: "End" };

const Report = (seconds: number, events: ReadonlyArray<readonly [string, number]>): Step => ({
  kind: "Report",
  seconds,
  events,
});
const Mint: Step = { kind: "Mint" };
const End: Step = { kind: "End" };
const describeStep = (step: Step): string =>
  step.kind === "Report"
    ? `Report(${step.seconds}, [${step.events.map(([id, cost]) => `${id}:${cost}`).join(" ")}])`
    : step.kind;

describe("voice (crates/wonder-store/src/voice.rs)", () => {
  // Contract: dictionary words keep their order, a repeat (any case) is
  // ignored, and removing a word leaves the rest.
  it.effect("voice_words_add_remove_dedupe", () =>
    Effect.gen(function* () {
      const store = yield* VoiceStore;
      assert.deepStrictEqual(yield* store.voiceWords, []);
      yield* store.addVoiceWords(["T3", "Cupola"], 1);
      yield* store.addVoiceWords(["t3", "Wonder"], 2);
      assert.deepStrictEqual(yield* store.voiceWords, ["T3", "Cupola", "Wonder"]);
      yield* store.removeVoiceWords(["cupola"]);
      assert.deepStrictEqual(yield* store.voiceWords, ["T3", "Wonder"]);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Contract: settings default to a 15-minute session, no daily budget and
  // kept transcripts, and the table refuses a session over 55 minutes.
  it.effect("voice_settings_default_and_bounds", () =>
    Effect.gen(function* () {
      const store = yield* VoiceStore;
      assert.deepStrictEqual(yield* store.voiceSettings, defaultVoiceSettings);
      const set: VoiceSettings = {
        sessionLimitMinutes: 55,
        dailyMinutes: Option.some(30),
        dailyCents: Option.some(250),
        keepTranscripts: false,
      };
      yield* store.setVoiceSettings(set, "t");
      assert.deepStrictEqual(yield* store.voiceSettings, set);
      const over: VoiceSettings = { ...set, sessionLimitMinutes: 56 };
      const refused = yield* Effect.exit(store.setVoiceSettings(over, "t"));
      assert.strictEqual(refused._tag, "Failure");
      assert.deepStrictEqual(yield* store.voiceSettings, set);
    }).pipe(Effect.provide(layerMemory)),
  );

  // Invariant: a panel's usage is the largest connected total reported and
  // the sum of distinct usage events, whatever order, repetition or
  // interleaving with mints and the end the reports arrive in.
  it.effect("voice_usage_is_order_and_repeat_independent", () =>
    Effect.gen(function* () {
      const a = [["r1", 100]] as const;
      const b = [
        ["r1", 100],
        ["r2", 50],
      ] as const;
      const c = [["r2", 50]] as const;
      const orderings: ReadonlyArray<ReadonlyArray<Step>> = [
        [Report(10, a), Report(30, b)],
        [Report(30, b), Report(10, a)],
        [Report(30, b), Report(30, b)],
        [Report(10, a), End, Report(30, c)],
        [Report(30, c), Mint, Report(10, a), Report(10, a)],
        [End, Report(30, b), End],
        [Report(10, a), Mint, Report(30, b), Mint],
      ];
      for (const steps of orderings) {
        const label = steps.map(describeStep).join(", ");
        yield* Effect.gen(function* () {
          const store = yield* VoiceStore;
          yield* store.recordVoiceMint("p", "d", 1_000, 901_000);
          let mints = 1;
          for (const step of steps) {
            switch (step.kind) {
              case "Report": {
                const events = step.events.map(([id, cost]) => event(id, cost));
                yield* store.recordVoiceUsage("p", step.seconds, events);
                break;
              }
              case "Mint": {
                mints += 1;
                yield* store.recordVoiceMint("p", "d", 5_000, 999_999);
                break;
              }
              case "End": {
                yield* store.endVoicePanel("p", 2_000);
                break;
              }
            }
          }
          const panel = Option.getOrThrow(yield* store.voicePanel("p"));
          assert.strictEqual(panel.connectedSeconds, 30, label);
          assert.strictEqual(panel.usageEvents, 2, label);
          assert.strictEqual(panel.costMicrodollars, 150, label);
          assert.strictEqual(panel.mints, mints, label);
          assert.strictEqual(panel.openedAtMs, 1_000, "reconnect keeps the start");
          assert.strictEqual(panel.endsAtMs, 901_000, "reconnect keeps the end");
        }).pipe(Effect.provide(layerMemory));
      }
    }),
  );

  // Contract: transcripts keep the final text per item, link each thread
  // once, filter by thread, and deleting them all keeps the usage.
  it.effect("voice_transcripts_link_threads_and_delete_without_usage", () =>
    Effect.gen(function* () {
      const store = yield* VoiceStore;
      yield* store.recordVoiceMint("p1", "d", 1_000, 9_000);
      yield* store.recordVoiceMint("p2", "d", 2_000, 9_000);
      yield* store.recordVoiceUsage("p1", 60, [event("r", 7)]);
      const entry = (
        itemId: string,
        speaker: string,
        text: string,
        atMs: number,
      ): VoiceTranscriptEntry => ({ itemId, speaker, text, atMs });
      yield* store.saveVoiceTranscript("p1", [entry("i1", "owner", "send hi", 1_100)], ["chat-a"]);
      yield* store.saveVoiceTranscript(
        "p1",
        [
          entry("i1", "owner", "Send hi to the release chat.", 1_100),
          entry("i2", "voice", "Sent.", 1_200),
        ],
        ["chat-a", "chat-b"],
      );
      yield* store.saveVoiceTranscript("p2", [entry("j1", "owner", "Hello", 2_100)], []);

      const all = yield* store.voiceTranscripts(Option.none(), 10);
      assert.deepStrictEqual(
        all.map((summary) => summary.panelId),
        ["p2", "p1"],
      );
      assert.strictEqual(all[1]!.preview, "Send hi to the release chat.");
      assert.strictEqual(all[1]!.entryCount, 2);
      assert.deepStrictEqual(all[1]!.threadIds, ["chat-a", "chat-b"]);
      const linked = yield* store.voiceTranscripts(Option.some("chat-b"), 10);
      assert.strictEqual(linked.length, 1);
      assert.strictEqual(linked[0]!.panelId, "p1");
      const [, entries, threads] = Option.getOrThrow(yield* store.voiceTranscript("p1"));
      assert.strictEqual(entries.length, 2);
      assert.strictEqual(entries[1]!.text, "Sent.");
      assert.strictEqual(threads.length, 2);

      assert.strictEqual(yield* store.deleteVoiceTranscripts, 2);
      assert.deepStrictEqual(yield* store.voiceTranscripts(Option.none(), 10), []);
      assert.isTrue(Option.isNone(yield* store.voiceTranscript("p1")));
      const panel = Option.getOrThrow(yield* store.voicePanel("p1"));
      assert.deepStrictEqual([panel.connectedSeconds, panel.costMicrodollars], [60, 7]);

      yield* store.pruneVoicePanels(1_500);
      assert.isTrue(Option.isNone(yield* store.voicePanel("p1")));
      assert.isTrue(Option.isSome(yield* store.voicePanel("p2")));
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the constants and the default the Rust module exports.
  it.effect("voice_constants_and_default_settings", () =>
    Effect.sync(() => {
      assert.strictEqual(VOICE_SESSION_LIMIT_DEFAULT_MINUTES, 15);
      assert.strictEqual(VOICE_SESSION_LIMIT_MAX_MINUTES, 55);
      assert.deepStrictEqual(defaultVoiceSettings, {
        sessionLimitMinutes: 15,
        dailyMinutes: Option.none(),
        dailyCents: Option.none(),
        keepTranscripts: true,
      });
    }),
  );

  // Not a Rust test: the table CHECKs, a negative cost stored as 0 (`cost_microdollars.max(0)`),
  // and what the other read and prune paths return.
  it.effect("voice_tables_refuse_unknown_kinds_and_panels_list_since", () =>
    Effect.gen(function* () {
      const store = yield* VoiceStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.recordVoiceMint("old", "d", 1_000, 9_000);
      yield* store.recordVoiceMint("new", "d", 2_000, 9_000);
      assert.isFalse(yield* store.endVoicePanel("missing", 5));
      assert.isTrue(yield* store.endVoicePanel("old", 5));
      assert.isTrue(yield* store.endVoicePanel("old", 6));
      const old = Option.getOrThrow(yield* store.voicePanel("old"));
      assert.deepStrictEqual(old.endedAtMs, Option.some(5));
      assert.strictEqual(old.deviceId, "d");
      assert.deepStrictEqual(
        (yield* store.voicePanelsSince(1_000)).map((panel) => panel.id),
        ["old", "new"],
      );
      assert.deepStrictEqual(
        (yield* store.voicePanelsSince(1_001)).map((panel) => panel.id),
        ["new"],
      );

      yield* store.recordVoiceUsage("old", 1, [event("negative", -5)]);
      assert.strictEqual(Option.getOrThrow(yield* store.voicePanel("old")).costMicrodollars, 0);
      // `INSERT OR IGNORE` also skips a row its CHECK refuses: an unknown source is dropped
      // without an error and the rest of the report is kept, as in Rust.
      yield* store.recordVoiceUsage("old", 99, [
        { source: "audio", id: "x", costMicrodollars: 1 },
        { source: "transcription", id: "x", costMicrodollars: 2 },
      ]);
      const reported = Option.getOrThrow(yield* store.voicePanel("old"));
      assert.deepStrictEqual(
        [reported.connectedSeconds, reported.usageEvents, reported.costMicrodollars],
        [99, 2, 2],
      );
      const badSpeaker = yield* Effect.exit(
        store.saveVoiceTranscript(
          "old",
          [
            { itemId: "ok", speaker: "owner", text: "kept?", atMs: 1 },
            { itemId: "bad", speaker: "agent", text: "no", atMs: 2 },
          ],
          ["chat"],
        ),
      );
      assert.strictEqual(badSpeaker._tag, "Failure");
      assert.strictEqual(yield* count("cupola_voice_transcript_entries"), 0);
      for (const statement of [
        "INSERT INTO cupola_voice_settings VALUES (2, 15, NULL, NULL, 1, 't')",
        "INSERT INTO cupola_voice_settings VALUES (1, 0, NULL, NULL, 1, 't')",
        "INSERT INTO cupola_voice_settings VALUES (1, 15, 1441, NULL, 1, 't')",
        "INSERT INTO cupola_voice_settings VALUES (1, 15, NULL, 100001, 1, 't')",
        "INSERT INTO cupola_voice_settings VALUES (1, 15, NULL, NULL, 2, 't')",
        "UPDATE cupola_voice_panels SET mints = -1 WHERE id = 'old'",
        "UPDATE cupola_voice_panels SET connected_seconds = -1 WHERE id = 'old'",
      ]) {
        const exit = yield* Effect.exit(sql.unsafe(statement));
        assert.strictEqual(exit._tag, "Failure", statement);
      }

      // A stale panel with a saved transcript survives the prune with its usage and links.
      yield* store.saveVoiceTranscript(
        "old",
        [{ itemId: "i", speaker: "voice", text: "Hi", atMs: 1 }],
        ["chat"],
      );
      yield* store.pruneVoicePanels(10_000);
      assert.isTrue(Option.isSome(yield* store.voicePanel("old")));
      assert.isTrue(Option.isNone(yield* store.voicePanel("new")));
      assert.strictEqual(yield* count("cupola_voice_usage_events"), 2);
      // No owner line: the preview is empty (`unwrap_or_default`).
      const summaries = yield* store.voiceTranscripts(Option.none(), 10);
      assert.strictEqual(summaries[0]!.preview, "");
      assert.strictEqual(summaries[0]!.startedAtMs, 1_000);
      assert.deepStrictEqual(summaries[0]!.endedAtMs, Option.some(5));
      assert.deepStrictEqual(yield* store.voiceTranscripts(Option.none(), 0), []);
    }).pipe(Effect.provide(layerMemory)),
  );
});
