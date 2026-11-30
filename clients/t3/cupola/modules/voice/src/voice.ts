/**
 * Voice mode: the owner's OpenAI key stays on this computer. A paired phone asks for a short-lived
 * OpenAI Realtime client secret per voice session and never receives the key itself. Responses
 * and logs never carry the key, and OpenAI's error bodies are not forwarded because they can
 * quote part of it.
 *
 * Ported from crates/wonderd/src/voice.rs: the constants, the pure functions and the `Voice`
 * state. The route handlers are `index.ts`.
 */
import type { SecretItem } from "@cupola/module-secrets-store";
import type { Voice as VoiceTables } from "@cupola/store";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

/** crates/wonderd/src/voice.rs FEATURE */
export const FEATURE = "voice.openai.v1";
/** crates/wonderd/src/voice.rs LIMITS_FEATURE: mints need a panel ID; limits, usage and transcripts. */
export const LIMITS_FEATURE = "voice.limits.v1";
export const OPENAI_API = "https://api.openai.com";
/** The realtime model voice sessions use; `WONDER_VOICE_MODEL` overrides it for development. */
export const DEFAULT_MODEL = "gpt-realtime-2.1";
export const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
export const VOICE = "marin";
/** How long a minted secret can open a connection. The phone connects at once. */
export const CLIENT_SECRET_SECONDS = 120;
export const MAX_KEY_BYTES = 512;
/** Client secrets one open voice panel may mint: the first connection and a few reconnects. */
export const PANEL_MINTS_MAX = 6;
/** Client secrets one device may mint per `DEVICE_MINT_WINDOW_MS`. */
export const DEVICE_MINTS_MAX = 6;
export const DEVICE_MINT_WINDOW_MS = 10 * 60 * 1000;
/** Panels without a saved transcript are forgotten after this long. */
export const PANEL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The computer itself (loopback owner), which has no paired device ID. */
export const THIS_MAC = "this-mac";
/** How long a credit reading (or a refusal) is reused. */
export const CREDITS_TTL_MS = 600 * 1000;
/** Most dictionary words sent to the transcriber; more dilutes the prompt. */
export const DICTIONARY_PROMPT_WORDS = 100;
/** Longest single dictionary entry, in characters. */
export const DICTIONARY_WORD_CHARS = 40;
export const USAGE_EVENTS_MAX = 200;
export const ID_MAX = 128;
export const TRANSCRIPT_ENTRIES_MAX = 200;
export const TRANSCRIPT_TEXT_MAX = 8_000;
export const TRANSCRIPT_THREADS_MAX = 50;

export interface VoiceShape {
  readonly keys: SecretItem;
  readonly apiBase: string;
  readonly model: string;
  /** Serializes key changes so a save and a removal cannot interleave. */
  readonly change: Semaphore.Semaphore;
  /** Serializes mint decisions (panel, rate and budget checks). */
  readonly mints: Semaphore.Semaphore;
  /** Each device's recent mint times (milliseconds), oldest first. Held under `mints`. */
  readonly recentMints: Map<string, number[]>;
}

/** crates/wonderd/src/voice.rs Voice */
export class Voice extends Context.Service<Voice, VoiceShape>()("@cupola/module-voice/voice") {}

/** crates/wonderd/src/voice.rs Voice::with_api_base */
export function makeVoice(options: { readonly keys: SecretItem; readonly apiBase: string; readonly model: string }): VoiceShape {
  return {
    keys: options.keys,
    apiBase: options.apiBase,
    model: options.model,
    change: Semaphore.makeUnsafe(1),
    mints: Semaphore.makeUnsafe(1),
    recentMints: new Map(),
  };
}

/** crates/wonderd/src/voice.rs Voice::new: the model `WONDER_VOICE_MODEL` names when it is valid. */
export function modelFrom(env: string | undefined): string {
  return env !== undefined && validModel(env) ? env : DEFAULT_MODEL;
}

/** crates/wonderd/src/voice.rs valid_model */
export function validModel(model: string): boolean {
  return model !== "" && model.length <= 64 && /^[A-Za-z0-9._-]+$/.test(model);
}

/** crates/wonderd/src/voice.rs plausible_key: `sk-` and printable, with no whitespace. */
export function plausibleKey(key: string): boolean {
  const bytes = Buffer.byteLength(key, "utf8");
  return key.startsWith("sk-") && bytes >= 20 && bytes <= MAX_KEY_BYTES && /^[\x21-\x7e]+$/.test(key);
}

/** crates/wonderd/src/voice.rs transcription_prompt: the transcriber's prompt, undefined when empty. */
export function transcriptionPrompt(words: ReadonlyArray<string>): string | undefined {
  if (words.length === 0) return undefined;
  return `The speaker may use these words and names: ${words.slice(0, DICTIONARY_PROMPT_WORDS).join(", ")}.`;
}

/** Rust `str::split_whitespace`: runs of Unicode `White_Space`. */
const splitWhitespace = (text: string): ReadonlyArray<string> =>
  text.split(/\p{White_Space}+/u).filter((part) => part !== "");

/** crates/wonderd/src/voice.rs clean_word: single line, trimmed, bounded. */
export function cleanWord(word: string): string | undefined {
  const cleaned = splitWhitespace(word).join(" ");
  return cleaned !== "" && [...cleaned].length <= DICTIONARY_WORD_CHARS && !cleaned.includes(",") ? cleaned : undefined;
}

/**
 * crates/wonderd/src/voice.rs session_request: the session asked of OpenAI. Instructions and tools
 * come from the phone after it connects, because the phone carries out the tool calls.
 */
export function sessionRequest(model: string, words: ReadonlyArray<string>): Record<string, unknown> {
  const prompt = transcriptionPrompt(words);
  const transcription: Record<string, unknown> =
    prompt === undefined ? { model: TRANSCRIPTION_MODEL } : { model: TRANSCRIPTION_MODEL, prompt };
  return {
    expires_after: { anchor: "created_at", seconds: CLIENT_SECRET_SECONDS },
    session: {
      type: "realtime",
      model,
      output_modalities: ["audio"],
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          noise_reduction: { type: "near_field" },
          transcription,
          turn_detection: {
            type: "semantic_vad",
            // Short app commands should finish promptly, while semantic VAD still permits pauses
            // within an utterance.
            eagerness: "high",
            create_response: true,
            interrupt_response: true,
          },
        },
        output: { format: { type: "audio/pcm", rate: 24000 }, voice: VOICE },
      },
    },
  };
}

/** crates/wonderd/src/voice.rs valid_panel_id: an ID the phone generates each time it opens voice. */
export function validPanelId(id: string): boolean {
  return /^[A-Za-z0-9_-]{8,64}$/.test(id);
}

/** Rust `i64::rem_euclid`. */
const remEuclid = (value: number, modulus: number): number => ((value % modulus) + modulus) % modulus;

/** crates/wonderd/src/voice.rs day_start_ms: the start of today on this computer's clock. */
export function dayStartMs(nowMs: number): number {
  const now = DateTime.makeZoned(nowMs, { timeZone: DateTime.zoneMakeLocal() });
  return Option.match(now, {
    onNone: () => nowMs - remEuclid(nowMs, 86_400_000),
    onSome: (zoned) => DateTime.toEpochMillis(DateTime.startOf(zoned, "day")),
  });
}

/**
 * crates/wonderd/src/voice.rs billed_seconds: the phone's reported connected time when it reported
 * anything; otherwise the time the panel has been open, up to its session limit, so a phone that
 * never reports still uses up the budget.
 */
export function billedSeconds(panel: VoiceTables.VoicePanel, nowMs: number): number {
  if (panel.connectedSeconds > 0 || panel.usageEvents > 0) return panel.connectedSeconds;
  const until = Math.min(Option.getOrElse(panel.endedAtMs, () => nowMs), panel.endsAtMs);
  return Math.max(Math.trunc((until - panel.openedAtMs) / 1000), 0);
}

/** crates/wonderd/src/voice.rs Today */
export interface Today {
  readonly seconds: number;
  readonly costMicrodollars: number;
}

/** crates/wonderd/src/voice.rs cents: whole cents as dollars. */
export const cents = (whole: number): number => whole / 100;

/** crates/wonderd/src/voice.rs today: what today's panels used. */
export function todayOf(panels: ReadonlyArray<VoiceTables.VoicePanel>, nowMs: number): Today {
  return panels.reduce(
    (today, panel) => ({
      seconds: today.seconds + billedSeconds(panel, nowMs),
      costMicrodollars: today.costMicrodollars + panel.costMicrodollars,
    }),
    { seconds: 0, costMicrodollars: 0 },
  );
}

/** crates/wonderd/src/voice.rs Refusal: why a mint is refused, with the reason the phone shows. */
export type Refusal =
  | { readonly kind: "invalid_request" }
  | { readonly kind: "other_device" }
  | { readonly kind: "panel_ended" }
  | { readonly kind: "session_limit"; readonly minutes: number }
  | { readonly kind: "panel_mints" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "daily_minutes"; readonly minutes: number }
  | { readonly kind: "daily_cost"; readonly limit: number };

/** Rust `{:.2}` of a non-negative `f64`. */
const twoDecimals = (value: number): string => value.toFixed(2);

/** crates/wonderd/src/voice.rs Refusal::detail */
export function refusalDetail(refusal: Refusal): string {
  switch (refusal.kind) {
    case "invalid_request":
      return "Update Cupola on this phone to use voice.";
    case "other_device":
      return "This voice session belongs to another device. Start voice again.";
    case "panel_ended":
      return "This voice session has ended. Start voice again.";
    case "session_limit":
      return `This voice session reached its ${refusal.minutes}-minute limit. Start voice again to keep talking.`;
    case "panel_mints":
      return "Voice reconnected too many times. Close voice and start it again.";
    case "rate_limited":
      return "Voice was started too many times in the last few minutes. Wait a few minutes and try again.";
    case "daily_minutes":
      return `Today's voice limit of ${refusal.minutes} minute${refusal.minutes === 1 ? "" : "s"} is used up. It resets at midnight, or you can raise it in Voice settings.`;
    case "daily_cost":
      return `Today's voice spending limit of $${twoDecimals(cents(refusal.limit))} is used up. It resets at midnight, or you can raise it in Voice settings.`;
  }
}

/**
 * crates/wonderd/src/voice.rs check_mint: whether this mint may go ahead. `recent` is the device's
 * mint count in the rate window, already pruned.
 */
export function checkMint(
  panel: VoiceTables.VoicePanel | undefined,
  device: string,
  settings: VoiceTables.VoiceSettings,
  today: Today,
  recent: number,
  nowMs: number,
): Refusal | undefined {
  if (panel !== undefined) {
    if (panel.deviceId !== device) return { kind: "other_device" };
    if (Option.isSome(panel.endedAtMs)) return { kind: "panel_ended" };
    if (nowMs >= panel.endsAtMs) {
      const minutes = Math.trunc((panel.endsAtMs - panel.openedAtMs) / 60_000);
      return { kind: "session_limit", minutes: Number(BigInt.asUintN(32, BigInt(Math.max(minutes, 1)))) };
    }
    if (panel.mints >= PANEL_MINTS_MAX) return { kind: "panel_mints" };
  }
  if (recent >= DEVICE_MINTS_MAX) return { kind: "rate_limited" };
  if (Option.isSome(settings.dailyMinutes) && today.seconds >= settings.dailyMinutes.value * 60) {
    return { kind: "daily_minutes", minutes: settings.dailyMinutes.value };
  }
  if (Option.isSome(settings.dailyCents) && today.costMicrodollars >= settings.dailyCents.value * 10_000) {
    return { kind: "daily_cost", limit: settings.dailyCents.value };
  }
  return undefined;
}

/** OpenAI's published USD rates per 1M tokens (2026-10-18), i.e. microdollars per token. An estimate. */
const RATE = {
  TEXT_IN: 4.0,
  AUDIO_IN: 32.0,
  IMAGE_IN: 5.0,
  TEXT_CACHED: 0.4,
  AUDIO_CACHED: 0.4,
  IMAGE_CACHED: 0.5,
  TEXT_OUT: 24.0,
  AUDIO_OUT: 64.0,
  TRANSCRIBE_IN: 1.25,
  TRANSCRIBE_OUT: 5.0,
  /** $0.003 per minute. */
  TRANSCRIBE_PER_SECOND: 50.0,
} as const;

/** Rust `f64::round`: half away from zero. */
export const rustRound = (value: number): number => Math.sign(value) * Math.round(Math.abs(value));

const member = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** `value.get(field).and_then(Value::as_f64).unwrap_or(0.0).max(0.0)` */
const count = (value: unknown, field: string): number => {
  const found = member(value, field);
  const number = typeof found === "number" ? found : typeof found === "bigint" ? Number(found) : 0;
  return Math.max(number, 0);
};

/**
 * crates/wonderd/src/voice.rs usage_cost: the estimated cost of one usage event in microdollars,
 * or undefined when it is not a usage event voice knows.
 */
export function usageCost(source: string, usage: unknown): number | undefined {
  let cost: number;
  if (source === "transcription" && member(usage, "type") === "duration") {
    cost = count(usage, "seconds") * RATE.TRANSCRIBE_PER_SECOND;
  } else if (source === "transcription") {
    cost = count(usage, "input_tokens") * RATE.TRANSCRIBE_IN + count(usage, "output_tokens") * RATE.TRANSCRIBE_OUT;
  } else if (source === "response") {
    const inputs = member(usage, "input_token_details");
    const outputs = member(usage, "output_token_details");
    const cached = member(inputs, "cached_tokens_details");
    cost = 0;
    for (const [field, full, cache] of [
      ["text_tokens", RATE.TEXT_IN, RATE.TEXT_CACHED],
      ["audio_tokens", RATE.AUDIO_IN, RATE.AUDIO_CACHED],
      ["image_tokens", RATE.IMAGE_IN, RATE.IMAGE_CACHED],
    ] as const) {
      const hits = count(cached, field);
      cost += Math.max(count(inputs, field) - hits, 0) * full + hits * cache;
    }
    cost += count(outputs, "text_tokens") * RATE.TEXT_OUT + count(outputs, "audio_tokens") * RATE.AUDIO_OUT;
  } else {
    return undefined;
  }
  return rustRound(cost);
}

/** crates/wonderd/src/voice.rs plain_id: non-empty, at most 128 bytes, no control characters. */
export function plainId(id: string): boolean {
  return id !== "" && Buffer.byteLength(id, "utf8") <= ID_MAX && !/\p{Cc}/u.test(id);
}
