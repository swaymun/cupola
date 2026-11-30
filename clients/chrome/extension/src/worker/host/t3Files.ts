/**
 * T3's files through the sealed channel's `http.request` (docs/protocol/RPC.md, "HTTP through
 * `http.request`"): the bytes behind a signed asset link (a Project's icon, an attachment's
 * preview, a download) and an attachment upload. T3's web app asks its server for these over
 * HTTP; a Cupola tab has no server to ask, so the worker asks the paired computer:
 *
 * - `GET /api/assets/<token>/<file>` is the computer's `GET /api/v1/t3/assets/<token>/<file>`;
 *   a file in a subfolder (`<token>/images/x.png`) goes as one encoded name (`assetHostPath`).
 *   The computer names the bytes' SHA-256; a file that does not match is not shown.
 * - `POST /api/attachments/upload/<token>` is the computer's
 *   `POST /api/v1/t3/attachments/upload/<token>`, sent in chunks of at most 128 KiB which the
 *   computer stages and hands to T3 whole. The computer checks the file's size, hash and type.
 *
 * The signed link is T3's credential for the file; nothing else is sent.
 */
import { bytesToBase64, sha256Hex } from "../../seam/bytes.ts";
import { UPLOAD_PULL_BYTES, type HttpPortUpload } from "../../seam/protocol.ts";
import { HostRefused, NOT_RUNNING, type HostResponse, type RequestOptions } from "./connection.ts";

/** What these calls need of the paired computer's connection (`HostConnection.request`). */
export type FileRequest = (method: string, path: string, body?: unknown, options?: RequestOptions) => Promise<HostResponse>;

const ASSET_PREFIX = "/api/assets/";
const UPLOAD_PATH = /^\/api\/attachments\/upload\/[^/]+$/;

/** One name in a file's path, decoded; `undefined` for one that could leave the page's folder. */
function fileSegment(raw: string): string | undefined {
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  // Empty (`a//b`, a leading `/`), `.`, `..`, a separator or NUL hidden by encoding, or a drive (`C:`).
  if (name === "" || name === "." || name === ".." || /[/\\\0]/.test(name) || /^[A-Za-z]:/.test(name)) return undefined;
  return name;
}

/**
 * T3's path for an asset (`/api/v1/t3/assets/<token>/<file>`), or `undefined` for a path that is
 * not one. A page's files may sit in its subfolders (`images/chart.png`): the computer's route
 * takes the file as one segment, and T3 decodes it and joins it to the page's own folder, so the
 * names go as one percent-encoded segment. A name that could climb out (`..`, `%2e%2e`, an
 * encoded separator, an absolute or drive path) is refused here, before anything is asked.
 */
function assetHostPath(pathname: string): string | undefined {
  if (!pathname.startsWith(ASSET_PREFIX)) return undefined;
  const [token, ...file] = pathname.slice(ASSET_PREFIX.length).split("/");
  if (token === undefined || token === "" || fileSegment(token) !== token || file.length === 0) return undefined;
  const names = file.map(fileSegment);
  if (names.some((name) => name === undefined)) return undefined;
  return `/api/v1/t3/assets/${token}/${encodeURIComponent((names as Array<string>).join("/"))}`;
}

export const isAssetPath = (pathname: string): boolean => assetHostPath(pathname) !== undefined;
export const isUploadPath = (pathname: string): boolean => UPLOAD_PATH.test(pathname);

/** T3's `/api/<rest>` as the computer's sealed path, query unchanged. */
const hostPath = (pathname: string, search: string): string => `/api/v1/t3/${pathname.slice("/api/".length)}${search}`;

export interface FileAnswer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bytes: Uint8Array;
}

const sentenceAnswer = (status: number, message: string): FileAnswer => ({
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  bytes: new TextEncoder().encode(JSON.stringify({ message })),
});

export const FILE_GONE = "This file link has expired or the file is gone. Open it again.";
export const FILE_DAMAGED = "The file did not arrive whole, so it wasn't opened. Open it again.";
export const FILE_WRONG_TYPE = "This file isn't the kind of file it says it is, so it wasn't opened.";
export const COMPUTER_QUIET = NOT_RUNNING;

const essence = (contentType: string): string => (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();

/**
 * The headers a file is shown with on an extension address. A page from the computer must never
 * run as an extension page: HTML gets T3's own sandbox (scripts, in an origin of its own), and
 * anything that is not a picture, sound, movie or PDF gets a sandbox with nothing allowed.
 */
export function fileHeaders(contentType: string): Record<string, string> {
  const type = essence(contentType);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=3600",
  };
  if (type === "text/html") {
    headers["content-security-policy"] = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
  } else if (
    type !== "application/pdf" &&
    !(/^(image|audio|video)\/[a-z0-9.+-]+$/.test(type) && !type.endsWith("+xml") && !type.endsWith("/xml"))
  ) {
    headers["content-security-policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }
  return headers;
}

/** The bytes behind one signed asset link, checked against the computer's SHA-256. */
export async function assetFromComputer(request: FileRequest, pathname: string, search: string): Promise<FileAnswer> {
  const path = assetHostPath(pathname);
  if (path === undefined) return sentenceAnswer(404, FILE_GONE);
  let answer: HostResponse;
  try {
    answer = await request("GET", `${path}${search}`, undefined, { bytes: true });
  } catch {
    return sentenceAnswer(503, COMPUTER_QUIET);
  }
  if (answer.status !== 200 || answer.bytes === undefined) {
    if (answer.status === 422) return sentenceAnswer(422, FILE_WRONG_TYPE);
    if (answer.status === 503 || answer.status === 502) return sentenceAnswer(answer.status, COMPUTER_QUIET);
    return sentenceAnswer(answer.status >= 400 ? answer.status : 502, FILE_GONE);
  }
  if (answer.sha256 === undefined || answer.contentType === undefined || (await sha256Hex(answer.bytes)) !== answer.sha256) {
    return sentenceAnswer(502, FILE_DAMAGED);
  }
  return { status: 200, headers: fileHeaders(answer.contentType), bytes: answer.bytes };
}

/** What the tab is told when the computer refuses an upload, by the computer's code. */
const UPLOAD_SENTENCES: Readonly<Record<string, string>> = {
  upload_too_large: "This file is too large to attach. Files can be up to 50 MB.",
  upload_type_mismatch: "This file isn't the kind of file its name says, so it wasn't attached.",
  upload_integrity: "The file changed while it was being sent. Attach it again.",
  upload_busy: "Too many files are being sent at once. Try again in a moment.",
  t3_unavailable: "The computer's chat service didn't answer. Try again.",
};
export const UPLOAD_EXPIRED = "This upload took too long to start. Attach the file again.";
export const UPLOAD_INTERRUPTED = "The connection to the computer dropped while sending. Attach the file again.";
export const UPLOAD_HOST_OLD = "Cupola on this computer can't take attachments yet. Update Cupola there with cupola update, then attach the file again.";
export const UPLOAD_HOST_SLOW = "The computer's chat service took too long to take the file. Attach it again.";

export interface UploadSource {
  /** `length` bytes of the file from `offset`; `acknowledged` is what the computer holds so far. */
  readonly read: (offset: number, length: number, acknowledged: number) => Promise<Uint8Array>;
  readonly signal: AbortSignal;
}

/** How an upload waits between tries; tests pass a clock of their own. */
export interface UploadTiming {
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

const realTiming: UploadTiming = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    }),
};

/**
 * How long an upload keeps trying without the computer holding a byte more: a reconnect, a busy
 * connection, or T3 still taking the whole file (the host gives T3 `POST_LIMIT_MS`, 60 s).
 */
export const UPLOAD_PATIENCE_MS = 60_000;
/** The waits between tries, the last repeated. */
export const UPLOAD_BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000, 5_000] as const;
/** How many times one upload may be sent back to an earlier offset (the computer lost what it staged). */
const MAX_REWINDS = 6;
/** rpc-core `codes.INVALID_PARAMS`: a computer whose `http.request` has no `upload`. */
const INVALID_PARAMS = -32602;

/**
 * Sends one file to T3's upload link in chunks, resuming from what the computer holds when a
 * chunk's answer is lost. A dropped connection, a busy one, or the computer still handing the whole
 * file to T3 is waited out, with growing pauses, for up to `UPLOAD_PATIENCE_MS` without progress.
 * The answer is T3's (204), or a refusal with a sentence for the tab.
 */
export async function uploadToComputer(
  request: FileRequest,
  pathname: string,
  search: string,
  upload: HttpPortUpload,
  source: UploadSource,
  timing: UploadTiming = realTiming,
): Promise<FileAnswer> {
  if (!isUploadPath(pathname)) return sentenceAnswer(404, UPLOAD_EXPIRED);
  const path = hostPath(pathname, search);
  let offset = 0;
  let rewinds = 0;
  /** Tries since the computer last held more bytes, and when that was. */
  let tries = 0;
  let progressAt = timing.now();
  /** Waits before the next try; false when patience is spent. */
  const pause = async (): Promise<boolean> => {
    if (timing.now() - progressAt >= UPLOAD_PATIENCE_MS) return false;
    const wait = UPLOAD_BACKOFF_MS[Math.min(tries, UPLOAD_BACKOFF_MS.length - 1)]!;
    tries += 1;
    await timing.sleep(Math.min(wait, Math.max(0, progressAt + UPLOAD_PATIENCE_MS - timing.now())), source.signal);
    return true;
  };
  const moved = (to: number): void => {
    if (to > offset) {
      tries = 0;
      progressAt = timing.now();
    }
    offset = to;
  };
  for (;;) {
    if (source.signal.aborted) return sentenceAnswer(499, "Upload cancelled");
    const length = Math.min(UPLOAD_PULL_BYTES, upload.size - offset);
    const chunk = await source.read(offset, length, offset);
    if (chunk.length !== length) return sentenceAnswer(400, UPLOAD_INTERRUPTED);
    let answer: HostResponse;
    try {
      answer = await request("POST", path, undefined, {
        upload: {
          offset,
          totalBytes: upload.size,
          sha256: upload.sha256,
          contentType: upload.contentType,
          chunkBase64: bytesToBase64(chunk),
        },
      });
    } catch (error) {
      // The computer answered, but its `http.request` does not know `upload`: an older Cupola there.
      if (error instanceof HostRefused && error.code === INVALID_PARAMS) return sentenceAnswer(502, UPLOAD_HOST_OLD);
      // The connection dropped, is reconnecting, or is busy: wait, then ask where to go on.
      if (!(await pause())) return sentenceAnswer(503, UPLOAD_INTERRUPTED);
      continue;
    }
    if (answer.status === 202 && answer.staged !== undefined && answer.staged > offset) {
      moved(answer.staged);
      continue;
    }
    if (answer.status === 409 && answer.errorCode === "upload_offset" && answer.staged !== undefined) {
      if (answer.staged > upload.size) return sentenceAnswer(503, UPLOAD_INTERRUPTED);
      if (answer.staged === upload.size) {
        // The computer holds the whole file and is still handing it to T3: ask again for T3's answer.
        moved(upload.size);
        if (!(await pause())) return sentenceAnswer(504, UPLOAD_HOST_SLOW);
        continue;
      }
      if (answer.staged < offset) {
        rewinds += 1;
        if (rewinds > MAX_REWINDS) return sentenceAnswer(503, UPLOAD_INTERRUPTED);
      }
      moved(answer.staged);
      continue;
    }
    if (answer.status >= 200 && answer.status < 300 && answer.status !== 202) {
      return { status: answer.status, headers: {}, bytes: new Uint8Array() };
    }
    const known = answer.errorCode === undefined ? undefined : UPLOAD_SENTENCES[answer.errorCode];
    if (known !== undefined) return sentenceAnswer(answer.status, known);
    // T3's own refusal: an expired or altered link is its 404; anything else is its sentence.
    if (answer.status === 404) return sentenceAnswer(404, UPLOAD_EXPIRED);
    const said = typeof answer.json === "string" && answer.json.length <= 300 ? answer.json : undefined;
    return sentenceAnswer(answer.status >= 400 ? answer.status : 502, said ?? `The computer did not take the file (${answer.status}).`);
  }
}
