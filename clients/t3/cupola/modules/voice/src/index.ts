// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 of the key for the credits cache.
/**
 * Cupola's `voice` module: voice mode. The owner's OpenAI key stays here (`secrets-store`); a
 * paired phone gets a short-lived Realtime client secret per session.
 *
 * The route handlers of crates/wonderd/src/voice.rs, one Rust function to one TypeScript function.
 * The RPC methods `voice.status`, `voice.setKey`, `voice.removeKey`, `voice.dictionary` and
 * `voice.updateDictionary` are routed to these routes by `rpc-core` (`Protocol.route`).
 */
import * as NodeCrypto from "node:crypto";

import { Decode, Http, Router, Serde, State } from "@cupola/module-rpc-core";
import * as SecretsStore from "@cupola/module-secrets-store";
import { Voice as VoiceTables } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as Log from "./log.ts";
import * as T3Voice from "./t3Voice.ts";
import {
  checkMint,
  cleanWord,
  CREDITS_TTL_MS,
  cents,
  DEVICE_MINT_WINDOW_MS,
  DICTIONARY_PROMPT_WORDS,
  DICTIONARY_WORD_CHARS,
  makeVoice,
  modelFrom,
  OPENAI_API,
  PANEL_RETENTION_MS,
  plainId,
  plausibleKey,
  type Refusal,
  refusalDetail,
  rustRound,
  sessionRequest,
  THIS_MAC,
  type Today,
  todayOf,
  dayStartMs,
  TRANSCRIPT_ENTRIES_MAX,
  TRANSCRIPT_TEXT_MAX,
  TRANSCRIPT_THREADS_MAX,
  USAGE_EVENTS_MAX,
  ID_MAX,
  usageCost,
  validPanelId,
  Voice,
  type VoiceShape,
} from "./voice.ts";

export { HostLog } from "./log.ts";
export * as T3Voice from "./t3Voice.ts";
export { makeVoice, Voice, type VoiceShape } from "./voice.ts";

/** crates/wonderd/src/voice.rs SaveKey */
const SaveKey = Decode.strict({ apiKey: Schema.String });
/** crates/wonderd/src/voice.rs MintRequest */
const MintRequest = Decode.strict({ panelId: Schema.String });
/** crates/wonderd/src/voice.rs UsageEventReport */
const UsageEventReport = Decode.strict({ source: Schema.String, id: Schema.String, usage: Decode.Value });
/** crates/wonderd/src/voice.rs UsageReport */
const UsageReport = Decode.strict({ connectedSeconds: Decode.U32, events: Decode.withDefault(Schema.Array(UsageEventReport), () => []) });
/** crates/wonderd/src/voice.rs TranscriptEntryReport */
const TranscriptEntryReport = Decode.strict({
  id: Schema.String,
  speaker: Schema.String,
  text: Schema.String,
  atMs: Decode.I64,
});
/** crates/wonderd/src/voice.rs TranscriptReport */
const TranscriptReport = Decode.strict({
  entries: Decode.withDefault(Schema.Array(TranscriptEntryReport), () => []),
  threadIds: Decode.withDefault(Schema.Array(Schema.String), () => []),
});
/** crates/wonderd/src/voice.rs SettingsChange */
const SettingsChange = Decode.strict({
  sessionLimitMinutes: Decode.option(Decode.U32),
  dailyMinutes: Decode.nullable(Decode.U32),
  dailyDollars: Decode.nullable(Decode.F64),
  keepTranscripts: Decode.option(Schema.Boolean),
});
/** crates/wonderd/src/voice.rs DictionaryChange */
const DictionaryChange = Decode.strict({
  add: Decode.withDefault(Schema.Array(Schema.String), () => []),
  remove: Decode.withDefault(Schema.Array(Schema.String), () => []),
});

/** crates/wonderd/src/voice.rs failure: `{"detail": …}` with the status. */
const failure = (status: number, detail: string): Http.HostResponse => Http.jsonValue(status, { detail });

/** crates/wonderd/src/voice.rs store_failure */
const storeFailure = (): Http.HostResponse =>
  failure(503, "Voice settings on your computer could not be read. Try again.");

/** crates/wonderd/src/voice.rs Today::json */
const todayJson = (today: Today): Serde.Writable => ({
  spokenSeconds: today.seconds,
  estimatedDollars: new Serde.Float(cents(Math.trunc((Math.max(today.costMicrodollars, 0) + 9_999) / 10_000))),
});

/** crates/wonderd/src/voice.rs settings_json */
const settingsJson = (settings: VoiceTables.VoiceSettings, today: Today): Serde.Writable => ({
  sessionLimitMinutes: settings.sessionLimitMinutes,
  sessionLimitMaxMinutes: VoiceTables.VOICE_SESSION_LIMIT_MAX_MINUTES,
  dailyMinutes: Option.getOrNull(settings.dailyMinutes),
  dailyDollars: Option.match(settings.dailyCents, { onNone: () => null, onSome: (limit) => new Serde.Float(cents(limit)) }),
  keepTranscripts: settings.keepTranscripts,
  today: todayJson(today),
});

/** crates/wonderd/src/voice.rs device_id: the paired device, or this computer. */
const deviceId = (authority: Http.Authority): string => authority.device?.deviceId ?? THIS_MAC;

/** crates/wonderd/src/voice.rs CREDITS_CACHE: process-wide, under a digest of the key. */
let creditsCache: { readonly fingerprint: string; readonly at: number; readonly body: Serde.Writable } | undefined;

/**
 * One request to OpenAI with the key as a bearer token: its status and its body as JSON (undefined
 * when the body is not JSON), or undefined when OpenAI could not be reached in `timeoutMs`.
 * Redirects are not followed (reqwest `Policy::none`).
 */
const openAi = (request: HttpClientRequest.HttpClientRequest, key: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.bearerToken(request, key));
    const body = yield* Effect.option(response.json);
    return { status: response.status, body: Option.getOrUndefined(body) as unknown };
  }).pipe(
    Effect.timeout(Duration.millis(timeoutMs)),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );

const member = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** The route handlers over `Voice`, the voice tables and the host log. */
export const makeHandlers = Effect.gen(function* () {
  const voice = yield* Voice;
  const store = yield* VoiceTables.VoiceStore;
  const log = yield* Log.HostLog;
  const nowMs = Clock.currentTimeMillis;

  const owner = (authority: Http.Authority): Http.HostResponse | undefined =>
    authority.owner ? undefined : Http.missingExtension("wonderd::OwnerAuthority");

  /** crates/wonderd/src/voice.rs Voice::status */
  const statusOf = Effect.map(voice.keys.read, (key) => ({ provider: "openai", configured: key !== undefined, model: voice.model }));

  const statusResponse = Effect.match(statusOf, {
    onSuccess: (value) => Http.jsonValue(200, value),
    onFailure: (error) => failure(503, error.detail),
  });

  /** crates/wonderd/src/voice.rs today */
  const today = (at: number) => Effect.map(store.voicePanelsSince(dayStartMs(at)), (panels) => todayOf(panels, at));

  /** crates/wonderd/src/voice.rs status: `GET /api/v1/voice`, whether voice has a key here. */
  const status = Effect.fn("voice.status")(function* ({ authority }: Router.RouteContext) {
    return owner(authority) ?? (yield* statusResponse);
  });

  /** crates/wonderd/src/voice.rs read_credits */
  const readCredits = Effect.fn("voice.readCredits")(function* (key: string) {
    const unavailable: Serde.Writable = { available: false };
    const response = yield* openAi(HttpClientRequest.get(`${voice.apiBase}/v1/dashboard/billing/credit_grants`), key, 8_000);
    if (response === undefined || response.status < 200 || response.status > 299) return unavailable;
    const body = response.body;
    if (body === undefined) return unavailable;
    const left = member(body, "total_available");
    if (typeof left !== "number" || !Number.isFinite(left) || left < 0) return unavailable;
    const granted = member(body, "total_granted");
    return {
      available: true,
      remainingUsd: new Serde.Float(left),
      grantedUsd: typeof granted === "number" ? new Serde.Float(granted) : null,
    } satisfies Serde.Writable;
  });

  /**
   * crates/wonderd/src/voice.rs credits: `GET /api/v1/voice/credits`, the prepaid credit left on
   * the saved key when OpenAI's billing API lets this key read it; `{"available": false}` otherwise.
   */
  const credits = Effect.fn("voice.credits")(function* ({ authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    const key = yield* Effect.orElseSucceed(voice.keys.read, () => undefined);
    if (key === undefined) return Http.jsonValue(200, { available: false });
    // Cached under a digest of the key so a changed key is read again at once.
    const fingerprint = NodeCrypto.createHash("sha256").update(key, "utf8").digest().subarray(0, 8).toString("hex");
    const at = yield* nowMs;
    if (creditsCache !== undefined && creditsCache.fingerprint === fingerprint && at - creditsCache.at < CREDITS_TTL_MS) {
      return Http.jsonValue(200, creditsCache.body);
    }
    const body = yield* readCredits(key);
    creditsCache = { fingerprint, at: yield* nowMs, body };
    return Http.jsonValue(200, body);
  });

  /** crates/wonderd/src/voice.rs save_key: checks the key with OpenAI, then keeps it. Never repeats it. */
  const saveKey = Effect.fn("voice.saveKey")(function* ({ request, authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    const body = Http.jsonBody(request, SaveKey);
    if (Result.isFailure(body)) return body.failure;
    const key = body.success.apiKey.trim();
    if (!plausibleKey(key)) return failure(422, "That is not an OpenAI API key. Keys start with sk-.");
    return yield* Semaphore.withPermit(voice.change)(
      Effect.gen(function* () {
        const check = yield* openAi(HttpClientRequest.get(`${voice.apiBase}/v1/models/${voice.model}`), key, 15_000);
        if (check === undefined) return failure(502, "OpenAI could not be reached to check the key. Try again.");
        if (check.status === 401) return failure(422, "OpenAI did not accept this key. Check it and try again.");
        if (check.status === 404 || check.status === 403) {
          return failure(422, "This key cannot use OpenAI's realtime voice model. Check the key's project permissions.");
        }
        if (check.status < 200 || check.status > 299) return failure(502, "OpenAI could not check the key right now. Try again.");
        const stored = yield* Effect.result(voice.keys.write(key));
        if (Result.isFailure(stored)) return failure(503, stored.failure.detail);
        yield* log.record("info", "voice.key_saved", { provider: "openai" });
        return yield* statusResponse;
      }),
    );
  });

  /** crates/wonderd/src/voice.rs remove_key */
  const removeKey = Effect.fn("voice.removeKey")(function* ({ authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    return yield* Semaphore.withPermit(voice.change)(
      Effect.gen(function* () {
        const removed = yield* Effect.result(voice.keys.remove);
        if (Result.isFailure(removed)) return failure(503, removed.failure.detail);
        yield* log.record("info", "voice.key_removed", { provider: "openai" });
        return yield* statusResponse;
      }),
    );
  });

  /** crates/wonderd/src/voice.rs refuse */
  const refuse = (refusal: Refusal, device: string) =>
    Effect.as(
      log.record("warning", "voice.session_refused", { provider: "openai", reason: refusal.kind, device }),
      failure(409, refusalDetail(refusal)),
    );

  /**
   * crates/wonderd/src/voice.rs create_session: `POST /api/v1/voice/sessions`, a short-lived
   * Realtime client secret for one voice session. Minted only for an open voice panel, within the
   * panel's session limit, the device's mint rate and today's budget.
   */
  const createSession = Effect.fn("voice.createSession")(function* ({ request, authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    const device = deviceId(authority);
    const bytes = Http.bytes(request);
    if (Result.isFailure(bytes)) return bytes.failure;
    const parsed = Decode.fromSlice(MintRequest, bytes.success);
    if (Result.isFailure(parsed) || !validPanelId(parsed.success.panelId)) {
      return yield* refuse({ kind: "invalid_request" }, device);
    }
    const panelId = parsed.success.panelId;
    return yield* Semaphore.withPermit(voice.mints)(
      Effect.gen(function* () {
        const now = yield* nowMs;
        let recent = voice.recentMints.get(device);
        if (recent === undefined) {
          recent = [];
          voice.recentMints.set(device, recent);
        }
        while (recent.length > 0 && now - recent[0]! >= DEVICE_MINT_WINDOW_MS) recent.shift();
        const read = yield* Effect.result(
          Effect.all([store.voiceSettings, store.voicePanel(panelId), today(now)]),
        );
        if (Result.isFailure(read)) return storeFailure();
        const [settings, panelFound, used] = read.success;
        const panel = Option.getOrUndefined(panelFound);
        const refusal = checkMint(panel, device, settings, used, recent.length, now);
        if (refusal !== undefined) return yield* refuse(refusal, device);
        const key = yield* Effect.result(voice.keys.read);
        if (Result.isFailure(key)) return failure(503, key.failure.detail);
        if (key.success === undefined) {
          return failure(
            409,
            "Add an OpenAI API key to use voice. Add it in Settings on this phone.",
          );
        }
        // Read at session start only; later edits apply to the next session.
        const words = yield* Effect.orElseSucceed(store.voiceWords, () => []);
        // Every request that reaches OpenAI counts toward the rate, also failed ones.
        recent.push(now);
        const response = yield* openAi(
          HttpClientRequest.bodyJsonUnsafe(
            HttpClientRequest.post(`${voice.apiBase}/v1/realtime/client_secrets`),
            sessionRequest(voice.model, words),
          ),
          key.success,
          15_000,
        );
        if (response === undefined) return failure(502, "OpenAI could not be reached from your computer. Try again.");
        const succeeded = response.status >= 200 && response.status <= 299;
        yield* log.record(succeeded ? "info" : "warning", "voice.session_minted", {
          provider: "openai",
          model: voice.model,
          status: response.status,
          device,
          panel: panelId,
          mint: panel === undefined ? 1 : panel.mints + 1,
        });
        if (response.status === 401) return failure(502, "OpenAI no longer accepts the saved key. Replace it in Settings.");
        if (response.status === 429) {
          return failure(
            502,
            "OpenAI's rate limit or quota for this key was reached. Check your OpenAI billing, then try again.",
          );
        }
        if (!succeeded) return failure(502, "OpenAI could not start a voice session. Try again.");
        const unexpected = failure(502, "OpenAI sent an unexpected reply. Try again.");
        const body = response.body;
        if (body === undefined) return unexpected;
        const secret = member(body, "value");
        const expiresAt = member(body, "expires_at");
        if (typeof secret !== "string" || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return unexpected;
        // Only an ephemeral secret goes to the phone, never something shaped like a long-lived key.
        if (!secret.startsWith("ek_")) return unexpected;
        const limitMs = settings.sessionLimitMinutes * 60_000;
        const panelEndsAtMs = panel === undefined ? now + limitMs : panel.endsAtMs;
        const minted = yield* Effect.result(store.recordVoiceMint(panelId, device, now, panelEndsAtMs));
        if (Result.isFailure(minted)) return storeFailure();
        yield* Effect.ignore(store.pruneVoicePanels(now - PANEL_RETENTION_MS));
        // The phone ends the session cleanly at the panel's limit, or earlier when today's minutes
        // run out first.
        let endsAtMs = panelEndsAtMs;
        let endsFor = "sessionLimit";
        if (Option.isSome(settings.dailyMinutes)) {
          const dailyEnd = now + (settings.dailyMinutes.value * 60 - used.seconds) * 1000;
          if (dailyEnd < panelEndsAtMs) {
            endsAtMs = dailyEnd;
            endsFor = "dailyLimit";
          }
        }
        return Http.jsonValue(200, {
          provider: "openai",
          clientSecret: secret,
          expiresAt,
          model: voice.model,
          url: `wss://api.openai.com/v1/realtime?model=${voice.model}`,
          panelId,
          sessionLimitSeconds: Math.trunc(limitMs / 1000),
          sessionEndsAt: Math.trunc(endsAtMs / 1000),
          sessionEndsFor: endsFor,
        });
      }),
    );
  });

  /** crates/wonderd/src/voice.rs owned_panel: the panel this device opened, or the answer why not. */
  const ownedPanel = (panelId: string, device: string) =>
    Effect.match(store.voicePanel(panelId), {
      onFailure: () => Result.fail(storeFailure()),
      onSuccess: (panel) =>
        Option.isSome(panel) && panel.value.deviceId === device
          ? Result.succeed(panel.value)
          : Result.fail(failure(404, "This voice session is not on your computer.")),
    });

  /** crates/wonderd/src/voice.rs end_panel: the voice panel closed, so no more secrets are minted for it. */
  const endPanel = Effect.fn("voice.endPanel")(function* (context: Router.RouteContext) {
    const refused = owner(context.authority);
    if (refused !== undefined) return refused;
    const device = deviceId(context.authority);
    const panelId = Router.pathParam(context, "panel");
    if (Result.isFailure(panelId)) return panelId.failure;
    const panel = yield* ownedPanel(panelId.success, device);
    if (Result.isFailure(panel)) return panel.failure;
    const ended = yield* Effect.result(store.endVoicePanel(panelId.success, yield* nowMs));
    return Result.isSuccess(ended) ? Http.status(204) : storeFailure();
  });

  /** crates/wonderd/src/voice.rs report_usage: the usage OpenAI reported to the phone. Answers today's totals. */
  const reportUsage = Effect.fn("voice.reportUsage")(function* (context: Router.RouteContext) {
    const refused = owner(context.authority);
    if (refused !== undefined) return refused;
    const device = deviceId(context.authority);
    const panelId = Router.pathParam(context, "panel");
    if (Result.isFailure(panelId)) return panelId.failure;
    const body = Http.jsonBody(context.request, UsageReport);
    if (Result.isFailure(body)) return body.failure;
    const report = body.success;
    const panel = yield* ownedPanel(panelId.success, device);
    if (Result.isFailure(panel)) return panel.failure;
    if (report.events.length > USAGE_EVENTS_MAX) return failure(422, "Too many usage events in one report.");
    const events: VoiceTables.VoiceUsageEvent[] = [];
    for (const event of report.events) {
      const cost = usageCost(event.source, Serde.toPlain(event.usage));
      if (cost === undefined || event.id === "" || Buffer.byteLength(event.id, "utf8") > ID_MAX) {
        return failure(422, "A usage event was not understood.");
      }
      events.push({ source: event.source, id: event.id, costMicrodollars: cost });
    }
    // The phone cannot have been connected longer than the panel's limit, plus a minute for clock
    // and reconnect slack.
    const most = Math.max(Math.trunc((panel.success.endsAtMs - panel.success.openedAtMs) / 1000) + 60, 0);
    const seconds = Math.min(report.connectedSeconds, most);
    const recorded = yield* Effect.result(store.recordVoiceUsage(panelId.success, seconds, events));
    if (Result.isFailure(recorded)) return storeFailure();
    const used = yield* Effect.result(today(yield* nowMs));
    return Result.isSuccess(used) ? Http.jsonValue(200, { today: todayJson(used.success) }) : storeFailure();
  });

  /** crates/wonderd/src/voice.rs save_transcript: what was said (text only), kept when the owner keeps transcripts. */
  const saveTranscript = Effect.fn("voice.saveTranscript")(function* (context: Router.RouteContext) {
    const refused = owner(context.authority);
    if (refused !== undefined) return refused;
    const device = deviceId(context.authority);
    const panelId = Router.pathParam(context, "panel");
    if (Result.isFailure(panelId)) return panelId.failure;
    const body = Http.jsonBody(context.request, TranscriptReport);
    if (Result.isFailure(body)) return body.failure;
    const report = body.success;
    const panel = yield* ownedPanel(panelId.success, device);
    if (Result.isFailure(panel)) return panel.failure;
    const valid =
      report.entries.length <= TRANSCRIPT_ENTRIES_MAX &&
      report.threadIds.length <= TRANSCRIPT_THREADS_MAX &&
      report.entries.every(
        (entry) =>
          plainId(entry.id) &&
          (entry.speaker === "owner" || entry.speaker === "voice") &&
          [...entry.text].length <= TRANSCRIPT_TEXT_MAX &&
          entry.atMs >= 0n,
      ) &&
      report.threadIds.every(plainId);
    if (!valid) return failure(422, "The voice transcript was not understood.");
    const settings = yield* Effect.result(store.voiceSettings);
    if (Result.isFailure(settings)) return storeFailure();
    const keep = settings.success.keepTranscripts;
    if (keep) {
      const entries = report.entries
        .filter((entry) => entry.text.trim() !== "")
        .map((entry) => ({ itemId: entry.id, speaker: entry.speaker, text: entry.text.trim(), atMs: Number(entry.atMs) }));
      const saved = yield* Effect.result(store.saveVoiceTranscript(panelId.success, entries, report.threadIds));
      if (Result.isFailure(saved)) return storeFailure();
    }
    return Http.jsonValue(200, { saved: keep });
  });

  /** crates/wonderd/src/voice.rs current_settings */
  const currentSettings = Effect.gen(function* () {
    const read = yield* Effect.result(Effect.all([store.voiceSettings, today(yield* nowMs)]));
    return Result.isSuccess(read) ? Http.jsonValue(200, settingsJson(read.success[0], read.success[1])) : storeFailure();
  });

  /** crates/wonderd/src/voice.rs settings: the owner's limits, whether transcripts are kept, and today's use. */
  const settings = Effect.fn("voice.settings")(function* ({ authority }: Router.RouteContext) {
    return owner(authority) ?? (yield* currentSettings);
  });

  /** crates/wonderd/src/voice.rs update_settings: changes the fields it names. */
  const updateSettings = Effect.fn("voice.updateSettings")(function* ({ request, authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    const body = Http.jsonBody(request, SettingsChange);
    if (Result.isFailure(body)) return body.failure;
    const change = body.success;
    const read = yield* Effect.result(store.voiceSettings);
    if (Result.isFailure(read)) return storeFailure();
    let next = read.success;
    if (change.sessionLimitMinutes !== undefined) {
      const minutes = change.sessionLimitMinutes;
      if (!(minutes >= 1 && minutes <= VoiceTables.VOICE_SESSION_LIMIT_MAX_MINUTES)) {
        return failure(422, `Choose a session limit from 1 to ${VoiceTables.VOICE_SESSION_LIMIT_MAX_MINUTES} minutes.`);
      }
      next = { ...next, sessionLimitMinutes: minutes };
    }
    if (change.dailyMinutes !== undefined) {
      const minutes = change.dailyMinutes;
      if (minutes !== null && !(minutes >= 1 && minutes <= 1440)) {
        return failure(422, "Choose a daily limit from 1 to 1,440 minutes, or no limit.");
      }
      next = { ...next, dailyMinutes: Option.fromNullishOr(minutes) };
    }
    if (change.dailyDollars !== undefined) {
      const limit = change.dailyDollars === null ? null : rustRound(change.dailyDollars * 100);
      if (limit !== null && !(limit >= 1 && limit <= 100_000)) {
        return failure(422, "Choose a daily spending limit from $0.01 to $1,000, or no limit.");
      }
      next = { ...next, dailyCents: Option.fromNullishOr(limit) };
    }
    if (change.keepTranscripts !== undefined) next = { ...next, keepTranscripts: change.keepTranscripts };
    const saved = yield* Effect.result(store.setVoiceSettings(next, String(yield* nowMs)));
    if (Result.isFailure(saved)) return failure(503, "Voice settings could not be saved on your computer. Try again.");
    return yield* currentSettings;
  });

  /** crates/wonderd/src/voice.rs current_words */
  const currentWords = Effect.match(store.voiceWords, {
    onSuccess: (words) => Http.jsonValue(200, { words: [...words] }),
    onFailure: () => storeFailure(),
  });

  /** crates/wonderd/src/voice.rs dictionary: the owner's words for voice transcription. */
  const dictionary = Effect.fn("voice.dictionary")(function* ({ authority }: Router.RouteContext) {
    return owner(authority) ?? (yield* currentWords);
  });

  /** crates/wonderd/src/voice.rs update_dictionary: adds and removes words, then returns them all. */
  const updateDictionary = Effect.fn("voice.updateDictionary")(function* ({ request, authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    const body = Http.jsonBody(request, DictionaryChange);
    if (Result.isFailure(body)) return body.failure;
    const change = body.success;
    const add: string[] = [];
    for (const word of change.add) {
      const cleaned = cleanWord(word);
      if (cleaned === undefined) {
        return failure(
          422,
          `"${word}" cannot be a dictionary word. Use up to ${DICTIONARY_WORD_CHARS} characters with no commas.`,
        );
      }
      add.push(cleaned);
    }
    const existing = yield* Effect.result(store.voiceWords);
    if (Result.isFailure(existing)) return storeFailure();
    const asciiLower = (text: string) => text.replace(/[A-Z]/g, (char) => char.toLowerCase());
    const fresh = add.filter((word) => !existing.success.some((have) => asciiLower(have) === asciiLower(word))).length;
    if (existing.success.length + fresh > DICTIONARY_PROMPT_WORDS) {
      return failure(422, `The dictionary holds up to ${DICTIONARY_PROMPT_WORDS} words. Remove some first.`);
    }
    const now = yield* nowMs;
    const saved = yield* Effect.result(
      Effect.andThen(store.removeVoiceWords(change.remove), store.addVoiceWords(add, now)),
    );
    if (Result.isFailure(saved)) return storeFailure();
    return yield* currentWords;
  });

  /** crates/wonderd/src/voice.rs transcripts: saved sessions, newest first, optionally of one thread. */
  const transcripts = Effect.fn("voice.transcripts")(function* ({ request, authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    // `Query<TranscriptQuery>`: `threadId`, other keys ignored, a repeated one refused.
    const threadIds = Http.queryPairs(request.query).filter(([name]) => name === "threadId");
    if (threadIds.length > 1) return Http.queryRejected("duplicate field `threadId`");
    const listed = yield* Effect.result(store.voiceTranscripts(Option.fromUndefinedOr(threadIds[0]?.[1]), 100));
    if (Result.isFailure(listed)) return storeFailure();
    return Http.jsonValue(200, {
      sessions: listed.success.map((session) => ({
        id: session.panelId,
        startedAtMs: session.startedAtMs,
        endedAtMs: Option.getOrNull(session.endedAtMs),
        entryCount: session.entryCount,
        preview: [...session.preview].slice(0, 200).join(""),
        threadIds: [...session.threadIds],
      })),
    });
  });

  /** crates/wonderd/src/voice.rs transcript: one saved session in order. */
  const transcript = Effect.fn("voice.transcript")(function* (context: Router.RouteContext) {
    const refused = owner(context.authority);
    if (refused !== undefined) return refused;
    const panelId = Router.pathParam(context, "panel");
    if (Result.isFailure(panelId)) return panelId.failure;
    const found = yield* Effect.result(store.voiceTranscript(panelId.success));
    if (Result.isFailure(found)) return storeFailure();
    if (Option.isNone(found.success)) return failure(404, "This voice transcript was deleted or never saved.");
    const [panel, entries, threads] = found.success.value;
    return Http.jsonValue(200, {
      id: panel.id,
      startedAtMs: panel.openedAtMs,
      endedAtMs: Option.getOrNull(panel.endedAtMs),
      threadIds: [...threads],
      entries: entries.map((entry) => ({ id: entry.itemId, speaker: entry.speaker, text: entry.text, atMs: entry.atMs })),
    });
  });

  /** crates/wonderd/src/voice.rs delete_transcripts: deletes every saved voice transcript. */
  const deleteTranscripts = Effect.fn("voice.deleteTranscripts")(function* ({ authority }: Router.RouteContext) {
    const refused = owner(authority);
    if (refused !== undefined) return refused;
    const deleted = yield* Effect.result(store.deleteVoiceTranscripts);
    if (Result.isFailure(deleted)) return failure(503, "Voice transcripts could not be deleted. Try again.");
    yield* log.record("info", "voice.transcripts_deleted", { sessions: deleted.success });
    return Http.jsonValue(200, { deletedSessions: deleted.success });
  });

  return {
    status,
    credits,
    saveKey,
    removeKey,
    createSession,
    endPanel,
    reportUsage,
    saveTranscript,
    settings,
    updateSettings,
    dictionary,
    updateDictionary,
    transcripts,
    transcript,
    deleteTranscripts,
  };
});

/** crates/wonderd/src/lib.rs router: the voice routes, in the Rust table's order. */
const layerRoutes = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* Router.HostRouter;
    const h = yield* makeHandlers;
    const routes: ReadonlyArray<Router.Route> = [
      { method: "GET", path: "/api/v1/voice", handler: h.status },
      { method: "GET", path: "/api/v1/voice/credits", handler: h.credits },
      { method: "PUT", path: "/api/v1/voice/openai-key", handler: h.saveKey },
      { method: "DELETE", path: "/api/v1/voice/openai-key", handler: h.removeKey },
      { method: "POST", path: "/api/v1/voice/sessions", handler: h.createSession },
      { method: "GET", path: "/api/v1/voice/settings", handler: h.settings },
      { method: "PUT", path: "/api/v1/voice/settings", handler: h.updateSettings },
      { method: "GET", path: "/api/v1/voice/dictionary", handler: h.dictionary },
      { method: "PUT", path: "/api/v1/voice/dictionary", handler: h.updateDictionary },
      { method: "DELETE", path: "/api/v1/voice/panels/{panel}", handler: h.endPanel },
      { method: "POST", path: "/api/v1/voice/panels/{panel}/usage", handler: h.reportUsage },
      { method: "POST", path: "/api/v1/voice/panels/{panel}/transcript", handler: h.saveTranscript },
      { method: "GET", path: "/api/v1/voice/transcripts", handler: h.transcripts },
      { method: "DELETE", path: "/api/v1/voice/transcripts", handler: h.deleteTranscripts },
      { method: "GET", path: "/api/v1/voice/transcripts/{panel}", handler: h.transcript },
    ];
    for (const route of routes) yield* router.add(route);
  }),
);

/** `Voice` over the state given, and the host log in the data folder. */
export const layerServices = (voice: VoiceShape) => Layer.mergeAll(Layer.succeed(Voice, voice), Log.layer);

/** The module over a `Voice` the caller built (tests: a key in memory, a stand-in for OpenAI). */
export const layerWith = (voice: VoiceShape) => layerRoutes.pipe(Layer.provide(layerServices(voice)));

/**
 * crates/wonderd/src/voice.rs Voice::keychain: the installed host's voice, its key in this
 * computer's secret store for the data folder, the model `WONDER_VOICE_MODEL` names.
 */
export const layerLive = Layer.effect(
  Voice,
  Effect.gen(function* () {
    const config = yield* State.HostConfig;
    const model = yield* Effect.orElseSucceed(Config.option(Config.String("WONDER_VOICE_MODEL")), () => Option.none<string>());
    const home = yield* Effect.orElseSucceed(Config.option(Config.String("HOME")), () => Option.none<string>());
    return makeVoice({
      keys: SecretsStore.voiceKeyStore(config.dataDir, { platform: process.platform, home: Option.getOrUndefined(home) }),
      apiBase: OPENAI_API,
      model: modelFrom(Option.getOrUndefined(model)),
    });
  }),
);

/** The phone's voice mode alone: the Rust host's voice routes (the recorded-wire tests' host). */
export const layerVoiceMode = layerRoutes.pipe(Layer.provide(Layer.mergeAll(layerLive, Log.layer)));

/** The phone's voice mode, and T3's voice input for a paired device (`t3Voice.ts`). */
export const layer = Layer.mergeAll(layerVoiceMode, T3Voice.layer);
