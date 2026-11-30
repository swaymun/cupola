/**
 * Voice sessions on this computer: the owner's limits, each voice panel the phone opened with the
 * usage it reported, the text transcripts kept when the owner allows it, and the owner's
 * dictionary (`cupola_voice_*`). The host decides what to refuse; this service only stores.
 *
 * Ported from crates/wonder-store/src/voice.rs, one Rust function to one member, same order.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SqlClient from "effect/sql/SqlClient";

import { type StoreError, StoreRowNotFoundError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

export const VOICE_SESSION_LIMIT_DEFAULT_MINUTES = 15;
/** OpenAI ends a Realtime session at 60 minutes; the phone ends it first. */
export const VOICE_SESSION_LIMIT_MAX_MINUTES = 55;

/** An `i64` kept in an INTEGER column: milliseconds or microdollars, so within ±2^53. */
const StoredI64 = Schema.Int.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
);

/** Rust reads these INTEGER columns as `i64` and narrows with `as u32`, which keeps the low 32 bits. */
const StoredU32 = StoredI64.pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((value) => Number(BigInt.asUintN(32, BigInt(value)))),
    encode: SchemaGetter.transform((value) => value),
  }),
);

/** crates/wonder-store/src/voice.rs VoiceSettings */
export const VoiceSettings = Schema.Struct({
  sessionLimitMinutes: StoredU32,
  /** Spoken minutes allowed per day on this computer; `None` is no limit. */
  dailyMinutes: Schema.OptionFromNullOr(StoredU32),
  /** Estimated OpenAI cost allowed per day, in cents; `None` is no limit. */
  dailyCents: Schema.OptionFromNullOr(StoredU32),
  keepTranscripts: Sql.SqliteBoolean,
});
export type VoiceSettings = typeof VoiceSettings.Type;

/** crates/wonder-store/src/voice.rs `impl Default for VoiceSettings` */
export const defaultVoiceSettings: VoiceSettings = {
  sessionLimitMinutes: VOICE_SESSION_LIMIT_DEFAULT_MINUTES,
  dailyMinutes: Option.none(),
  dailyCents: Option.none(),
  keepTranscripts: true,
};

/** crates/wonder-store/src/voice.rs VoicePanel */
export const VoicePanel = Schema.Struct({
  id: Schema.String,
  deviceId: Schema.String,
  openedAtMs: StoredI64,
  endsAtMs: StoredI64,
  endedAtMs: Schema.OptionFromNullOr(StoredI64),
  mints: StoredU32,
  connectedSeconds: StoredU32,
  /** Usage events reported for the panel and their summed cost. */
  usageEvents: StoredU32,
  costMicrodollars: StoredI64,
});
export type VoicePanel = typeof VoicePanel.Type;

/** crates/wonder-store/src/voice.rs VoiceUsageEvent */
export const VoiceUsageEvent = Schema.Struct({
  /** `response` or `transcription`. */
  source: Schema.String,
  id: Schema.String,
  costMicrodollars: StoredI64,
});
export type VoiceUsageEvent = typeof VoiceUsageEvent.Type;

/** crates/wonder-store/src/voice.rs VoiceTranscriptEntry */
export const VoiceTranscriptEntry = Schema.Struct({
  itemId: Schema.String,
  /** `owner` or `voice`. */
  speaker: Schema.String,
  text: Schema.String,
  atMs: StoredI64,
});
export type VoiceTranscriptEntry = typeof VoiceTranscriptEntry.Type;

/** crates/wonder-store/src/voice.rs VoiceTranscriptSummary */
export interface VoiceTranscriptSummary {
  readonly panelId: string;
  readonly startedAtMs: number;
  readonly endedAtMs: Option.Option<number>;
  readonly entryCount: number;
  readonly preview: string;
  readonly threadIds: ReadonlyArray<string>;
}

/** The row `voice_transcripts` selects, before its threads are read. */
const TranscriptSummaryRow = Schema.Struct({
  panelId: Schema.String,
  startedAtMs: StoredI64,
  endedAtMs: Schema.OptionFromNullOr(StoredI64),
  entryCount: StoredU32,
  preview: Schema.OptionFromNullOr(Schema.String),
});

/** crates/wonder-store/src/voice.rs PANEL_COLUMNS */
const PANEL_COLUMNS =
  'p.id, p.device_id AS "deviceId", p.opened_at_ms AS "openedAtMs", p.ends_at_ms AS "endsAtMs", p.ended_at_ms AS "endedAtMs", p.mints, p.connected_seconds AS "connectedSeconds", ' +
  '(SELECT COUNT(*) FROM cupola_voice_usage_events u WHERE u.panel_id=p.id) AS "usageEvents", ' +
  '(SELECT COALESCE(SUM(cost_microdollars),0) FROM cupola_voice_usage_events u WHERE u.panel_id=p.id) AS "costMicrodollars"';

export class VoiceStore extends Context.Service<
  VoiceStore,
  {
    /** The owner's limits; the defaults when none were saved. */
    readonly voiceSettings: Effect.Effect<VoiceSettings, StoreError>;
    readonly setVoiceSettings: (
      settings: VoiceSettings,
      now: string,
    ) => Effect.Effect<void, StoreError>;
    /** The owner's dictionary, oldest word first. */
    readonly voiceWords: Effect.Effect<ReadonlyArray<string>, StoreError>;
    /** Adds words; one already present (ignoring case) keeps its place. */
    readonly addVoiceWords: (
      words: ReadonlyArray<string>,
      nowMs: number,
    ) => Effect.Effect<void, StoreError>;
    readonly removeVoiceWords: (words: ReadonlyArray<string>) => Effect.Effect<void, StoreError>;
    readonly voicePanel: (id: string) => Effect.Effect<Option.Option<VoicePanel>, StoreError>;
    /** Panels opened at or after `sinceMs`, oldest first. */
    readonly voicePanelsSince: (
      sinceMs: number,
    ) => Effect.Effect<ReadonlyArray<VoicePanel>, StoreError>;
    /**
     * Counts one minted client secret, opening the panel on its first mint. An existing panel
     * keeps its opening time and end.
     */
    readonly recordVoiceMint: (
      id: string,
      deviceId: string,
      nowMs: number,
      endsAtMs: number,
    ) => Effect.Effect<void, StoreError>;
    /** The panel closed; no more secrets are minted for it. False when there is no such panel. */
    readonly endVoicePanel: (id: string, nowMs: number) => Effect.Effect<boolean, StoreError>;
    /**
     * Adds reported usage. Connected time is the phone's running total, so the largest report
     * wins; each usage event counts once however often or late it is reported.
     */
    readonly recordVoiceUsage: (
      panelId: string,
      connectedSeconds: number,
      events: ReadonlyArray<VoiceUsageEvent>,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Saves transcript text for a panel. A repeated item replaces its text (a later, final
     * transcript), and threads are linked once each.
     */
    readonly saveVoiceTranscript: (
      panelId: string,
      entries: ReadonlyArray<VoiceTranscriptEntry>,
      threadIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, StoreError>;
    /** Saved transcripts, newest first, optionally only those that acted on `threadId`. */
    readonly voiceTranscripts: (
      threadId: Option.Option<string>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<VoiceTranscriptSummary>, StoreError>;
    /**
     * One panel's saved transcript in spoken order, with its linked threads; `None` when nothing
     * was saved for it.
     */
    readonly voiceTranscript: (
      panelId: string,
    ) => Effect.Effect<
      Option.Option<
        readonly [VoicePanel, ReadonlyArray<VoiceTranscriptEntry>, ReadonlyArray<string>]
      >,
      StoreError
    >;
    /**
     * Deletes every saved transcript and its thread links. Usage stays, so the day's budget still
     * counts those sessions. Returns how many sessions had a transcript.
     */
    readonly deleteVoiceTranscripts: Effect.Effect<number, StoreError>;
    /**
     * Forgets usage of panels opened before `beforeMs` that have no saved transcript; budgets only
     * look at the current day.
     */
    readonly pruneVoicePanels: (beforeMs: number) => Effect.Effect<void, StoreError>;
  }
>()("@cupola/store/Voice/VoiceStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const transaction = <A>(operation: string, body: Effect.Effect<A, StoreError>) =>
    Sql.transaction(sql, operation, body);

  const panelColumns = sql.literal(PANEL_COLUMNS);

  // crates/wonder-store/src/voice.rs voice_panel
  const voicePanel = Effect.fn("VoiceStore.voicePanel")((id: string) =>
    Sql.optional(
      "voicePanel",
      VoicePanel,
      sql`SELECT ${panelColumns} FROM cupola_voice_panels p WHERE p.id=${id}`,
    ),
  );

  // crates/wonder-store/src/voice.rs voice_transcript_threads
  const voiceTranscriptThreads = Effect.fn("VoiceStore.voiceTranscriptThreads")(
    (operation: string, panelId: string) =>
      Sql.scalarAll(
        operation,
        Schema.String,
        sql`SELECT thread_id AS value FROM cupola_voice_transcript_threads WHERE panel_id=${panelId} ORDER BY thread_id`,
      ),
  );

  return VoiceStore.of({
    // crates/wonder-store/src/voice.rs voice_settings
    voiceSettings: Sql.optional(
      "voiceSettings",
      VoiceSettings,
      sql`SELECT session_limit_minutes AS "sessionLimitMinutes", daily_minutes AS "dailyMinutes", daily_cents AS "dailyCents", keep_transcripts AS "keepTranscripts" FROM cupola_voice_settings WHERE id=1`,
    ).pipe(Effect.map(Option.getOrElse(() => defaultVoiceSettings))),

    // crates/wonder-store/src/voice.rs set_voice_settings
    setVoiceSettings: Effect.fn("VoiceStore.setVoiceSettings")((settings, now) =>
      Sql.execute(
        "setVoiceSettings",
        sql`INSERT INTO cupola_voice_settings(id,session_limit_minutes,daily_minutes,daily_cents,keep_transcripts,updated_at) VALUES(1,${settings.sessionLimitMinutes},${Option.getOrNull(settings.dailyMinutes)},${Option.getOrNull(settings.dailyCents)},${settings.keepTranscripts ? 1 : 0},${now}) ON CONFLICT(id) DO UPDATE SET session_limit_minutes=excluded.session_limit_minutes, daily_minutes=excluded.daily_minutes, daily_cents=excluded.daily_cents, keep_transcripts=excluded.keep_transcripts, updated_at=excluded.updated_at`,
      )),

    // crates/wonder-store/src/voice.rs voice_words
    voiceWords: Sql.scalarAll(
      "voiceWords",
      Schema.String,
      sql`SELECT word AS value FROM cupola_voice_words ORDER BY added_at_ms, rowid`,
    ),

    // crates/wonder-store/src/voice.rs add_voice_words
    // No transaction in Rust: a failure part way keeps the words already added.
    addVoiceWords: Effect.fn("VoiceStore.addVoiceWords")(function* (words, nowMs) {
      for (const word of words) {
        yield* Sql.execute(
          "addVoiceWords",
          sql`INSERT OR IGNORE INTO cupola_voice_words(word, added_at_ms) VALUES(${word}, ${nowMs})`,
        );
      }
    }),

    // crates/wonder-store/src/voice.rs remove_voice_words
    removeVoiceWords: Effect.fn("VoiceStore.removeVoiceWords")(function* (words) {
      for (const word of words) {
        yield* Sql.execute(
          "removeVoiceWords",
          sql`DELETE FROM cupola_voice_words WHERE word=${word}`,
        );
      }
    }),

    voicePanel,

    // crates/wonder-store/src/voice.rs voice_panels_since
    voicePanelsSince: Effect.fn("VoiceStore.voicePanelsSince")((sinceMs) =>
      Sql.all(
        "voicePanelsSince",
        VoicePanel,
        sql`SELECT ${panelColumns} FROM cupola_voice_panels p WHERE p.opened_at_ms>=${sinceMs} ORDER BY p.opened_at_ms`,
      )),

    // crates/wonder-store/src/voice.rs record_voice_mint
    recordVoiceMint: Effect.fn("VoiceStore.recordVoiceMint")((id, deviceId, nowMs, endsAtMs) =>
      Sql.execute(
        "recordVoiceMint",
        sql`INSERT INTO cupola_voice_panels(id,device_id,opened_at_ms,ends_at_ms,mints) VALUES(${id},${deviceId},${nowMs},${endsAtMs},1) ON CONFLICT(id) DO UPDATE SET mints=mints+1`,
      )),

    // crates/wonder-store/src/voice.rs end_voice_panel
    endVoicePanel: Effect.fn("VoiceStore.endVoicePanel")((id, nowMs) =>
      Sql.affected(
        "endVoicePanel",
        sql`UPDATE cupola_voice_panels SET ended_at_ms=COALESCE(ended_at_ms, ${nowMs}) WHERE id=${id}`,
      ).pipe(Effect.map((rows) => rows > 0))),

    // crates/wonder-store/src/voice.rs record_voice_usage
    recordVoiceUsage: Effect.fn("VoiceStore.recordVoiceUsage")((panelId, connectedSeconds, events) =>
      transaction(
        "recordVoiceUsage",
        Effect.gen(function* () {
          yield* Sql.execute(
            "recordVoiceUsage",
            sql`UPDATE cupola_voice_panels SET connected_seconds=MAX(connected_seconds, ${connectedSeconds}) WHERE id=${panelId}`,
          );
          for (const event of events) {
            yield* Sql.execute(
              "recordVoiceUsage",
              sql`INSERT OR IGNORE INTO cupola_voice_usage_events(panel_id,source,event_id,cost_microdollars) VALUES(${panelId},${event.source},${event.id},${Math.max(event.costMicrodollars, 0)})`,
            );
          }
        }),
      )),

    // crates/wonder-store/src/voice.rs save_voice_transcript
    saveVoiceTranscript: Effect.fn("VoiceStore.saveVoiceTranscript")((panelId, entries, threadIds) =>
      transaction(
        "saveVoiceTranscript",
        Effect.gen(function* () {
          for (const entry of entries) {
            yield* Sql.execute(
              "saveVoiceTranscript",
              sql`INSERT INTO cupola_voice_transcript_entries(panel_id,item_id,speaker,text,at_ms) VALUES(${panelId},${entry.itemId},${entry.speaker},${entry.text},${entry.atMs}) ON CONFLICT(panel_id,item_id) DO UPDATE SET speaker=excluded.speaker, text=excluded.text`,
            );
          }
          for (const thread of threadIds) {
            yield* Sql.execute(
              "saveVoiceTranscript",
              sql`INSERT OR IGNORE INTO cupola_voice_transcript_threads(panel_id,thread_id) VALUES(${panelId},${thread})`,
            );
          }
        }),
      )),

    // crates/wonder-store/src/voice.rs voice_transcripts
    voiceTranscripts: Effect.fn("VoiceStore.voiceTranscripts")(function* (threadId, limit) {
      const thread = Option.getOrNull(threadId);
      const rows = yield* Sql.all(
        "voiceTranscripts",
        TranscriptSummaryRow,
        sql`SELECT p.id AS "panelId", p.opened_at_ms AS "startedAtMs", p.ended_at_ms AS "endedAtMs", (SELECT COUNT(*) FROM cupola_voice_transcript_entries e WHERE e.panel_id=p.id) AS "entryCount", (SELECT text FROM cupola_voice_transcript_entries e WHERE e.panel_id=p.id AND e.speaker='owner' ORDER BY at_ms, item_id LIMIT 1) AS preview FROM cupola_voice_panels p WHERE EXISTS (SELECT 1 FROM cupola_voice_transcript_entries e WHERE e.panel_id=p.id) AND (${thread} IS NULL OR EXISTS (SELECT 1 FROM cupola_voice_transcript_threads t WHERE t.panel_id=p.id AND t.thread_id=${thread})) ORDER BY p.opened_at_ms DESC, p.id LIMIT ${limit}`,
      );
      const summaries: Array<VoiceTranscriptSummary> = [];
      for (const row of rows) {
        const threadIds = yield* voiceTranscriptThreads("voiceTranscripts", row.panelId);
        summaries.push({
          panelId: row.panelId,
          startedAtMs: row.startedAtMs,
          endedAtMs: row.endedAtMs,
          entryCount: row.entryCount,
          preview: Option.getOrElse(row.preview, () => ""),
          threadIds,
        });
      }
      return summaries;
    }),

    // crates/wonder-store/src/voice.rs voice_transcript
    voiceTranscript: Effect.fn("VoiceStore.voiceTranscript")(function* (panelId) {
      const panel = yield* voicePanel(panelId);
      if (Option.isNone(panel)) return Option.none();
      const entries = yield* Sql.all(
        "voiceTranscript",
        VoiceTranscriptEntry,
        sql`SELECT item_id AS "itemId", speaker, text, at_ms AS "atMs" FROM cupola_voice_transcript_entries WHERE panel_id=${panelId} ORDER BY at_ms, item_id`,
      );
      if (entries.length === 0) return Option.none();
      const threads = yield* voiceTranscriptThreads("voiceTranscript", panelId);
      return Option.some([panel.value, entries, threads] as const);
    }),

    // crates/wonder-store/src/voice.rs delete_voice_transcripts
    deleteVoiceTranscripts: transaction(
      "deleteVoiceTranscripts",
      Effect.gen(function* () {
        const sessions = yield* Sql.scalarOptional(
          "deleteVoiceTranscripts",
          StoredI64,
          sql`SELECT COUNT(DISTINCT panel_id) AS value FROM cupola_voice_transcript_entries`,
        );
        if (Option.isNone(sessions)) {
          return yield* new StoreRowNotFoundError({ operation: "deleteVoiceTranscripts" });
        }
        yield* Sql.execute(
          "deleteVoiceTranscripts",
          sql`DELETE FROM cupola_voice_transcript_entries`,
        );
        yield* Sql.execute(
          "deleteVoiceTranscripts",
          sql`DELETE FROM cupola_voice_transcript_threads`,
        );
        return sessions.value;
      }),
    ),

    // crates/wonder-store/src/voice.rs prune_voice_panels
    pruneVoicePanels: Effect.fn("VoiceStore.pruneVoicePanels")((beforeMs) =>
      transaction(
        "pruneVoicePanels",
        Effect.gen(function* () {
          const stale = sql`SELECT id FROM cupola_voice_panels p WHERE p.opened_at_ms<${beforeMs} AND NOT EXISTS (SELECT 1 FROM cupola_voice_transcript_entries e WHERE e.panel_id=p.id)`;
          yield* Sql.execute(
            "pruneVoicePanels",
            sql`DELETE FROM cupola_voice_usage_events WHERE panel_id IN (${stale})`,
          );
          yield* Sql.execute(
            "pruneVoicePanels",
            sql`DELETE FROM cupola_voice_transcript_threads WHERE panel_id IN (${stale})`,
          );
          yield* Sql.execute(
            "pruneVoicePanels",
            sql`DELETE FROM cupola_voice_panels WHERE id IN (${stale})`,
          );
        }),
      )),
  });
});

export const layer = Layer.effect(VoiceStore, make);
