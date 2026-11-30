import { base64ToBytes, bytesToBase64, sha256Hex } from "./bytes.ts";
import {
  HTTP_PORT_NAME,
  isLinkUrl,
  type HttpPortPull,
  type HttpPortRequest,
  type HttpPortResponse,
  type HttpPortToTab,
  type HttpPortToWorker,
} from "./protocol.ts";

/** The browser's own fetch, kept before the page prelude puts `cupolaFetch` in its place. */
const browserFetch: typeof fetch = globalThis.fetch.bind(globalThis);

interface Pending {
  readonly resolve: (response: Response) => void;
  readonly reject: (error: unknown) => void;
  /** A binary body the worker pulls by range. */
  readonly body?: Blob;
  readonly onProgress?: (acknowledged: number, size: number) => void;
  /** The request as sent, for sending again on a new port when this one drops (`resumable`). */
  readonly message: HttpPortRequest;
  /** How many times it was sent again after its port dropped. */
  resumes: number;
}

/** How many times one request is sent again after the worker's port drops, and the pause before each. */
const MAX_PORT_RESUMES = 3;
const PORT_RESUME_MS = 300;

/**
 * A request that may be sent again when its port drops (the worker restarted): an upload, which
 * the computer resumes from the bytes it holds (worker/host/t3Files.ts), and a read.
 */
const resumable = (waiting: Pending): boolean =>
  waiting.body !== undefined || waiting.message.method === "GET" || waiting.message.method === "HEAD";

let port: chrome.runtime.Port | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();

function post(message: HttpPortToWorker): void {
  connectedPort().postMessage(message);
}

/** Sends the range of a binary body the worker asked for. */
async function answerPull(message: HttpPortPull, waiting: Pending): Promise<void> {
  const body = waiting.body;
  if (body === undefined) return;
  waiting.onProgress?.(message.acknowledged, body.size);
  const end = Math.min(body.size, message.offset + message.length);
  const bytes = new Uint8Array(await body.slice(message.offset, end).arrayBuffer());
  if (!pending.has(message.id)) return;
  try {
    post({ t: "body", id: message.id, offset: message.offset, base64: bytesToBase64(bytes) });
  } catch {
    // The port went away; its disconnect fails the request.
  }
}

function connectedPort(): chrome.runtime.Port {
  if (port !== undefined) return port;
  const connected = chrome.runtime.connect({ name: HTTP_PORT_NAME });
  connected.onMessage.addListener((message: HttpPortToTab) => {
    const waiting = pending.get(message.id);
    if (waiting === undefined) return;
    if (message.t === "pull") {
      void answerPull(message, waiting);
      return;
    }
    pending.delete(message.id);
    // A null body status may not carry a body.
    const nullBody = message.status === 204 || message.status === 304;
    const body = nullBody
      ? null
      : message.bodyEncoding === "base64"
        ? base64ToBytes(message.body)
        : message.body;
    if (waiting.body !== undefined) waiting.onProgress?.(waiting.body.size, waiting.body.size);
    waiting.resolve(new Response(body, { status: message.status, headers: message.headers }));
  });
  connected.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port === connected) port = undefined;
    for (const [id, waiting] of [...pending]) {
      if (resumable(waiting) && waiting.resumes < MAX_PORT_RESUMES) {
        // Still pending, so a cancel meanwhile ends it; sent again on a new port after a pause.
        waiting.resumes += 1;
        setTimeout(() => {
          if (pending.get(id) !== waiting) return;
          try {
            post(waiting.message);
          } catch (error) {
            pending.delete(id);
            waiting.reject(new TypeError(`The Cupola link is not reachable: ${String(error)}`));
          }
        }, PORT_RESUME_MS * waiting.resumes);
        continue;
      }
      // What fetch throws when a connection drops; callers already retry on it.
      pending.delete(id);
      waiting.reject(new TypeError("The Cupola link went away."));
    }
  });
  port = connected;
  return connected;
}

const TEXT_BODY = /json|text|x-www-form-urlencoded/i;

interface SendOptions {
  readonly signal: AbortSignal;
  readonly onProgress?: (acknowledged: number, size: number) => void;
  /** The body is a file whatever its type says (a text file is still an upload). */
  readonly file?: boolean;
}

/** Sends one request over the port: a text body inline, a binary body by pull. */
async function send(request: Request, options: SendOptions): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  // An upload is a file even when it is empty or its type is text.
  const binary = options.file === true || (hasBody && !TEXT_BODY.test(contentType)) ? await request.blob() : undefined;
  const message: HttpPortRequest = {
    t: "request",
    id: nextId++,
    method: request.method,
    url: request.url,
    headers: Object.fromEntries(request.headers),
    body: hasBody && binary === undefined ? await request.text() : null,
    ...(binary === undefined
      ? {}
      : {
          upload: {
            size: binary.size,
            // Hashed here, where the bytes are: the worker never holds the whole body.
            sha256: await sha256Hex(await binary.arrayBuffer()),
            contentType: contentType || binary.type || "application/octet-stream",
          },
        }),
  };
  return new Promise<Response>((resolve, reject) => {
    if (options.signal.aborted) {
      reject(options.signal.reason);
      return;
    }
    pending.set(message.id, {
      resolve,
      reject,
      message,
      resumes: 0,
      ...(binary === undefined ? {} : { body: binary }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    });
    options.signal.addEventListener(
      "abort",
      () => {
        if (!pending.delete(message.id)) return;
        reject(options.signal.reason);
        try {
          if (binary !== undefined) post({ t: "abort", id: message.id });
        } catch {
          // Nothing to tell: the port is gone.
        }
      },
      { once: true },
    );
    try {
      post(message);
    } catch (error) {
      pending.delete(message.id);
      reject(new TypeError(`The Cupola link is not reachable: ${String(error)}`));
    }
  });
}

/**
 * Replaces `fetch` for upstream's HTTP client. A request to a link address is answered by the
 * service worker over a port; the next request after the worker restarts connects a new port.
 * Any other address goes to the browser's fetch unchanged. A binary body (a file) is read by the
 * worker range by range, never copied to it whole.
 */
export async function cupolaFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  if (!isLinkUrl(request.url)) return browserFetch(input, init);
  return send(request, { signal: request.signal });
}

/**
 * A file upload to a link address, with progress: what upstream's attachment queue used an
 * `XMLHttpRequest` for (an XHR would go to the network, not the worker). Progress counts only
 * bytes the computer acknowledged. Rejects with the computer's sentence when it refuses.
 */
export function cupolaUpload(input: {
  readonly url: string;
  readonly file: Blob;
  readonly mimeType: string;
  readonly onProgress: (progress: number) => void;
}): { readonly done: Promise<void>; readonly abort: () => void } {
  const controller = new AbortController();
  const done = (async () => {
    if (!isLinkUrl(input.url)) throw new Error("Upload failed");
    const request = new Request(input.url, {
      method: "POST",
      headers: { "content-type": input.mimeType },
      body: input.file,
    });
    let response: Response;
    try {
      response = await send(request, {
        file: true,
        signal: controller.signal,
        onProgress: (acknowledged, size) => input.onProgress(size === 0 ? 1 : acknowledged / size),
      });
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Upload cancelled");
      throw error instanceof TypeError ? new Error("Upload failed") : error;
    }
    if (response.ok) return;
    const text = await response.text();
    let sentence: string | undefined;
    try {
      const parsed = JSON.parse(text) as { readonly message?: unknown };
      if (typeof parsed.message === "string" && parsed.message !== "") sentence = parsed.message;
    } catch {
      // Not JSON: no sentence.
    }
    // The status rides along for a caller that reports it (app/computerFiles.ts).
    throw Object.assign(new Error(sentence ?? `Upload rejected (${response.status})`), { status: response.status });
  })();
  return { done, abort: () => controller.abort(new Error("Upload cancelled")) };
}

/**
 * Saves a file a link asset URL names. The browser's download manager does not ask the worker
 * for an extension address (the download is cancelled), so the tab fetches it through the worker,
 * which checks it against the computer's SHA-256, and hands the browser a blob for the moment of
 * the click. Rejects with the worker's sentence when the file failed or is gone.
 */
export async function cupolaDownload(url: string, name: string): Promise<void> {
  const response = await browserFetch(url);
  if (!response.ok) {
    throw new Error((await response.text()).trim() || `The file could not be downloaded (${response.status}).`);
  }
  const blobUrl = URL.createObjectURL(await response.blob());
  try {
    const anchor = document.createElement("a");
    anchor.href = blobUrl;
    anchor.download = name;
    anchor.click();
  } finally {
    // The download has its own copy once started; nothing stays behind in the tab.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
  }
}

/**
 * Opens a file a link asset URL names in its own browser tab: the worker serves it there (images,
 * PDF and plain text are shown, anything else is downloaded with its name).
 */
export function cupolaOpenFile(url: string): void {
  void chrome.tabs.create({ url });
}
