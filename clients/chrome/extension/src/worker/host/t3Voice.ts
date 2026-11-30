/**
 * T3's voice input through the sealed channel's `http.request`. T3's web app dictates into its
 * composer over T3's HTTP voice routes (`/api/voice/…`); a Cupola tab has no server to ask, so the
 * worker asks the paired computer, whose `/api/v1/t3/voice/<rest>` is T3's `/api/voice/<rest>`
 * (clients/t3/cupola/modules/voice/src/t3Voice.ts). The computer calls T3 with a T3 session it holds
 * for this browser; the tab never holds a T3 credential.
 *
 * - A JSON call (status, models, a model's download or choice, transcript cleanup) goes as one call.
 * - A recording (`transcribe`) is larger than one call: the worker reads it from the tab range by
 *   range and sends it in chunks of `CHUNK_BYTES`, which the computer stages and hands T3 whole after
 *   checking its SHA-256. T3's answer to the last chunk is the tab's answer.
 * - Chrome carries recorded audio, not a live stream: T3's streaming transcription is a WebSocket of
 *   binary audio, which a Cupola tab's link does not carry. The status the tab reads says the model
 *   does not stream, so T3's app records, then transcribes when the person stops (its own path for a
 *   model without streaming), instead of opening a socket that would fail.
 */
import { bytesToBase64 } from "../../seam/bytes.ts";
import type { HttpPortUpload } from "../../seam/protocol.ts";
import type { FileRequest, UploadSource } from "./t3Files.ts";
import { HostRefused, NOT_RUNNING, type HostResponse } from "./connection.ts";

export const T3_PREFIX = "/api/voice/";
export const HOST_PREFIX = "/api/v1/t3/voice/";
/** One chunk of a recording: the computer takes at most 96 KiB of audio per call. */
export const CHUNK_BYTES = 96 * 1024;
/** How long the computer may take: a model's download is the longest, a transcription next. */
export const DOWNLOAD_WAIT_MS = 15 * 60_000;
export const TRANSCRIBE_WAIT_MS = 3 * 60_000;

export const isVoicePath = (pathname: string): boolean => pathname.startsWith(T3_PREFIX) && !pathname.slice(T3_PREFIX.length).split("/").some((part) => part === "" || part === "." || part === "..");
export const isRecordingPath = (pathname: string): boolean =>
  pathname === `${T3_PREFIX}transcribe` || /^\/api\/voice\/cloud\/[a-z0-9-]+\/transcribe$/.test(pathname);

export interface VoiceAnswer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const jsonAnswer = (status: number, value: unknown): VoiceAnswer => ({
  status,
  headers: { "content-type": "application/json" },
  body: value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value),
});

/** T3's error shape for the computer being away, which T3's app shows as a failed request. */
const away = (): VoiceAnswer => jsonAnswer(503, { _tag: "EnvironmentInternalError", message: NOT_RUNNING });

const waitFor = (rest: string): number | undefined =>
  rest === "models/download" ? DOWNLOAD_WAIT_MS : rest.endsWith("transcribe") || rest === "post-process" ? TRANSCRIBE_WAIT_MS : undefined;

/**
 * The status as the tab reads it: no streaming, so T3's app transcribes a recording when the person
 * stops instead of opening a stream (see above).
 */
export function recordedOnly(status: unknown): unknown {
  if (status === null || typeof status !== "object") return status;
  return { ...(status as Record<string, unknown>), supportsStreaming: false, supportsBufferedStreaming: false };
}

const answerOf = (response: HostResponse, pathname: string): VoiceAnswer => {
  const json = response.status === 200 && pathname === `${T3_PREFIX}status` ? recordedOnly(response.json) : response.json;
  return {
    status: response.status,
    headers: { "content-type": response.contentType ?? "application/json" },
    body: json === null || json === undefined ? "" : typeof json === "string" ? json : JSON.stringify(json),
  };
};

/** One JSON voice call: the tab's body and query go to the computer as they came. */
export async function voiceCall(request: FileRequest, method: string, pathname: string, search: string, body: string | null): Promise<VoiceAnswer> {
  const rest = pathname.slice(T3_PREFIX.length);
  let parsed: unknown;
  if (body !== null && body !== "") {
    try {
      parsed = JSON.parse(body);
    } catch {
      return jsonAnswer(400, { _tag: "EnvironmentInvalidRequestError", message: "Cupola sends voice settings as JSON." });
    }
  }
  try {
    const waitMs = waitFor(rest);
    return answerOf(await request(method, `${HOST_PREFIX}${rest}${search}`, parsed, waitMs === undefined ? undefined : { waitMs }), pathname);
  } catch (error) {
    if (error instanceof HostRefused) return jsonAnswer(404, { _tag: "EnvironmentResourceNotFoundError", message: "Cupola on this computer can't take voice input yet. Update Cupola there with cupola update." });
    return away();
  }
}

/** A recording, read from the tab range by range and sent to the computer in chunks. */
export async function voiceRecording(
  request: FileRequest,
  pathname: string,
  search: string,
  upload: HttpPortUpload,
  source: UploadSource,
): Promise<VoiceAnswer> {
  const rest = pathname.slice(T3_PREFIX.length);
  const path = `${HOST_PREFIX}${rest}${search}`;
  let offset = 0;
  let rewinds = 0;
  for (;;) {
    if (source.signal.aborted) return jsonAnswer(499, { _tag: "EnvironmentInvalidRequestError", message: "Voice input was cancelled." });
    const length = Math.min(CHUNK_BYTES, upload.size - offset);
    const bytes = length > 0 ? await source.read(offset, length, offset) : new Uint8Array();
    let response: HostResponse;
    try {
      response = await request(
        "POST",
        path,
        { offset, totalBytes: upload.size, sha256: upload.sha256, contentType: upload.contentType, chunk: bytesToBase64(bytes) },
        { waitMs: TRANSCRIBE_WAIT_MS },
      );
    } catch {
      return away();
    }
    if (response.status === 202) {
      offset += bytes.length;
      continue;
    }
    // The computer holds a different amount (it restarted, or an answer was lost): go on from there.
    const staged = (response.json as { readonly staged?: unknown } | null)?.staged;
    if (response.status === 409 && typeof staged === "number" && staged >= 0 && staged <= upload.size && rewinds < 6) {
      rewinds += 1;
      offset = staged;
      continue;
    }
    return answerOf(response, pathname);
  }
}
