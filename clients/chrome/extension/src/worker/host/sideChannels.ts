/**
 * A tab's side channels (`cupola.http` port, seam/linkFetch.ts): the HTTP requests T3's web app
 * makes to its server. Before it opens its RPC session the app reads the computer's descriptor and
 * its own sign-in session, and asks for a WebSocket ticket. The tab never signs in to T3: the host
 * dials T3 with a session it holds for this browser (RPC.md "T3 socket"), so these are answered
 * here from `server.getConfig`, read over a T3 socket. T3's signed links (an asset's bytes, an
 * attachment upload) go to the computer through `http.request` (t3Files.ts), and so does T3's voice
 * input (`/api/voice/…`, t3Voice.ts). Every other path is
 * answered "not found": the app falls back to its RPC session for snapshots.
 */
import { base64ToBytes, bytesToBase64 } from "../../seam/bytes.ts";
import { AUTH_KEY, DESCRIPTOR_KEY, type HttpPortRequest, type HttpPortToTab, type HttpPortToWorker } from "../../seam/protocol.ts";
import { recordCall } from "../callLog.ts";
import { NOT_RUNNING } from "./connection.ts";
import { withT3 } from "./t3Client.ts";
import { assetFromComputer, isAssetPath, isUploadPath, uploadToComputer, type FileAnswer, type FileRequest, type UploadSource } from "./t3Files.ts";
import type { SealedHost } from "./t3Socket.ts";
import { isRecordingPath, isVoicePath, voiceCall, voiceRecording } from "./t3Voice.ts";

export { AUTH_KEY, DESCRIPTOR_KEY };

/** T3's standard client scopes (`AuthStandardClientScopes`): what the host's session for this browser holds. */
const CLIENT_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
];

interface ServerConfigShape {
  readonly environment: { readonly capabilities?: Record<string, unknown> } & Record<string, unknown>;
  readonly auth: unknown;
}

/**
 * The computer's descriptor as the tab sees it. The browser panel is T3's Playwright preview,
 * which Cupola does not offer (the host refuses `preview.*` to a browser): links open as Chrome
 * tabs instead, so the capability that offers it is off.
 */
export function tabDescriptor(environment: ServerConfigShape["environment"]): Record<string, unknown> {
  return { ...environment, capabilities: { ...environment.capabilities, serverBrowser: false } };
}

/** What a pairing calls the computer until its name is read (host/connection.ts). */
const UNNAMED_COMPUTER = "this computer";

/**
 * The descriptor under the computer's name in Cupola. T3 labels a computer by its system name
 * (`scutil`, `hostnamectl`, the hostname); Cupola's pages, the phone and `cupola` use the name the
 * owner gave it (or that same system name when none was given), which the pairing keeps. One name
 * everywhere: the tab shows Cupola's.
 */
export function namedDescriptor(descriptor: Record<string, unknown>, name: string | undefined): Record<string, unknown> {
  const known = name?.trim();
  return known === undefined || known === "" || known === UNNAMED_COMPUTER ? descriptor : { ...descriptor, label: known };
}

export interface SideChannelHost {
  /**
   * The paired computer's sealed connection, once one is paired and the saved pairing is read.
   * `request` is its `http.request` (files and uploads, t3Files.ts).
   */
  readonly host: () => Promise<
    | (SealedHost & {
        readonly request?: FileRequest;
        readonly computer?: { readonly name: string };
        /** The computer's name as it is now, asked of the computer when it can be (connection.ts). */
        readonly currentName?: (options?: { readonly fresh?: boolean }) => Promise<string>;
      })
    | undefined
  >;
  /** The connection's phase, when the caller knows it: "reconnecting" answers from what was kept at once. */
  readonly state?: () => { readonly phase: string } | undefined;
  /** Where this computer's last good answers are kept (runtime.ts `RuntimeSlot`); this computer's keys by default. */
  readonly slot?: { readonly descriptorKey: string; readonly authKey: string };
}

/** Which computer a tab's request is for: the link address it names (seam/protocol.ts `linkComputer`). */
export type SideChannelRoute = (url: URL) => SideChannelHost | undefined;

/**
 * The computer's descriptor as a tab reads it, under Cupola's name for the computer; the last good
 * answer when the computer is away. `undefined` when nothing is paired and nothing is kept.
 */
export async function readDescriptor(link: SideChannelHost): Promise<Record<string, unknown> | undefined> {
  const descriptorKey = link.slot?.descriptorKey ?? DESCRIPTOR_KEY;
  const host = await link.host();
  if (host === undefined) {
    return (await chrome.storage.local.get(descriptorKey))[descriptorKey] as Record<string, unknown> | undefined;
  }
  const descriptor = await configOrKept(link, host, descriptorKey, (config) => tabDescriptor(config.environment));
  // A tab that loads after the owner renamed the computer shows the new name.
  return namedDescriptor(descriptor, (await host.currentName?.({ fresh: true })) ?? host.computer?.name);
}

/**
 * The computer's `server.getConfig`, or what its last good answer left in `chrome.storage.local`
 * under `key`: a tab opened while the computer is away still starts, and shows it as reconnecting.
 * While the connection is known to be reconnecting the kept answer is given at once, instead of
 * after the connection's own wait. With nothing kept the failure is the caller's.
 */
async function configOrKept<T>(link: SideChannelHost, host: SealedHost, key: string, pick: (config: ServerConfigShape) => T): Promise<T> {
  const kept = async (): Promise<T | undefined> => (await chrome.storage.local.get(key))[key] as T | undefined;
  if (link.state?.()?.phase === "reconnecting") {
    const value = await kept();
    if (value !== undefined) return value;
  }
  try {
    const value = pick(await readConfig(host));
    void chrome.storage.local.set({ [key]: value });
    return value;
  } catch (error) {
    const value = await kept();
    if (value !== undefined) return value;
    throw error;
  }
}

type Answer = Omit<Extract<HttpPortToTab, { t: "response" }>, "t" | "id">;

/** How long the worker waits for the tab to send a range it asked for. */
const PULL_WAIT_MS = 30_000;

/** One upload in flight on a port: how to cancel it, and the range the worker is waiting for. */
interface PortUpload {
  readonly abort: AbortController;
  waiting?: { readonly offset: number; readonly settle: (result: Uint8Array | Error) => void };
}

const json = (status: number, value: unknown): Answer => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

const notFound = (path: string): Answer =>
  json(404, { _tag: "EnvironmentResourceNotFoundError", message: `Cupola does not serve ${path} in Chrome.` });

async function readConfig(host: SealedHost): Promise<ServerConfigShape> {
  return withT3(host, (client) => client.request<ServerConfigShape>("server.getConfig", {}));
}

/** A file's bytes as a port answer: base64, with the file's own headers. */
const fileAnswer = (file: FileAnswer): Answer => ({
  status: file.status,
  headers: file.headers,
  body: bytesToBase64(file.bytes),
  bodyEncoding: "base64",
});

/** T3's signed links (t3Files.ts): an asset's bytes, or an upload read from the tab range by range. */
async function fileRoute(request: HttpPortRequest, url: URL, link: SideChannelHost, source: UploadSource | undefined): Promise<Answer | undefined> {
  const asset = request.method === "GET" && isAssetPath(url.pathname);
  const upload = request.method === "POST" && isUploadPath(url.pathname) && request.upload !== undefined && source !== undefined;
  if (!asset && !upload) return undefined;
  const host = await link.host();
  const hostRequest = host?.request?.bind(host);
  if (hostRequest === undefined) throw new Error("Nothing is paired.");
  return fileAnswer(
    asset
      ? await assetFromComputer(hostRequest, url.pathname, url.search)
      : await uploadToComputer(hostRequest, url.pathname, url.search, request.upload!, source!),
  );
}

/** T3's voice input (t3Voice.ts): a JSON call, or a recording read from the tab range by range. */
async function voiceRoute(request: HttpPortRequest, url: URL, link: SideChannelHost, source: UploadSource | undefined): Promise<Answer | undefined> {
  if (!isVoicePath(url.pathname)) return undefined;
  const host = await link.host();
  const hostRequest = host?.request?.bind(host);
  if (hostRequest === undefined) throw new Error("Nothing is paired.");
  if (request.method === "POST" && isRecordingPath(url.pathname)) {
    if (request.upload === undefined || source === undefined) return json(400, { _tag: "EnvironmentInvalidRequestError", message: "A recording is sent as audio." });
    return voiceRecording(hostRequest, url.pathname, url.search, request.upload, source);
  }
  return voiceCall(hostRequest, request.method, url.pathname, url.search, request.body);
}

async function answer(request: HttpPortRequest, link: SideChannelHost, source?: UploadSource): Promise<Answer> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const file = await fileRoute(request, url, link, source);
  if (file !== undefined) return file;
  const voice = await voiceRoute(request, url, link, source);
  if (voice !== undefined) return voice;
  if (route === "GET /.well-known/t3/environment") {
    // Not paired: the last computer's descriptor, if one is still kept, until the tab is sent to pairing.
    const descriptor = await readDescriptor(link);
    if (descriptor === undefined) throw new Error("Nothing is paired.");
    return json(200, descriptor);
  }
  if (route === "GET /api/auth/session") {
    const host = await link.host();
    if (host === undefined) return json(200, { authenticated: false, auth: null });
    // Signed in for as long as the pairing lasts, also while the computer is away: the app starts
    // from T3's auth descriptor as it last was and shows the computer as reconnecting.
    const auth = await configOrKept(link, host, link.slot?.authKey ?? AUTH_KEY, (config) => config.auth);
    return json(200, {
      authenticated: true,
      auth,
      scopes: CLIENT_SCOPES,
      sessionMethod: "browser-session-cookie",
      // The host's session for this browser lasts as long as the pairing; T3 never sees a cookie.
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
  }
  if (request.method === "POST" && /^\/api\/auth\/websocket-ticket(\/(rpc|media))?$/.test(url.pathname)) {
    // The tab's socket is the worker's port; the host authenticates the T3 socket. This ticket is
    // only what the app expects to put in the address it hands the port, which ignores it.
    return json(200, { ticket: "cupola-link", expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() });
  }
  if (route === "POST /api/observability/v1/traces") {
    // The app's own client traces, which T3's web app sends to its server. A tab keeps no
    // diagnostics (T3's tracing is off in Cupola); they are dropped here, not forwarded.
    return { status: 204, headers: {}, body: "" };
  }
  return notFound(url.pathname);
}

/** Serves one tab's side-channel port. */
export function serveSideChannels(port: chrome.runtime.Port, route: SideChannelHost | SideChannelRoute): void {
  const linkFor = (url: string): SideChannelHost | undefined => (typeof route === "function" ? route(new URL(url)) : route);
  const send = (message: HttpPortToTab) => {
    try {
      port.postMessage(message);
    } catch {
      // The tab went away.
    }
  };
  /** Uploads in flight on this port: who waits for which range, and how to cancel. */
  const uploads = new Map<number, PortUpload>();
  port.onDisconnect.addListener(() => {
    for (const upload of uploads.values()) upload.abort.abort();
    uploads.clear();
  });
  /** The tab's file, read range by range (`pull` and `body`): the worker never holds it whole. */
  const sourceOf = (id: number): UploadSource => {
    const abort = new AbortController();
    const upload: PortUpload = { abort };
    uploads.set(id, upload);
    abort.signal.addEventListener("abort", () => upload.waiting?.settle(new Error("Upload cancelled")), { once: true });
    return {
      signal: abort.signal,
      read: (offset, length, acknowledged) =>
        new Promise<Uint8Array>((resolve, reject) => {
          if (abort.signal.aborted) return reject(new Error("Upload cancelled"));
          const timer = setTimeout(() => upload.waiting?.settle(new Error("The tab did not send the file.")), PULL_WAIT_MS);
          upload.waiting = {
            offset,
            settle: (result) => {
              clearTimeout(timer);
              delete upload.waiting;
              if (result instanceof Error) reject(result);
              else resolve(result);
            },
          };
          send({ t: "pull", id, offset, length, acknowledged });
        }),
    };
  };
  port.onMessage.addListener((message: HttpPortToWorker) => {
    if (message.t === "body") {
      const waiting = uploads.get(message.id)?.waiting;
      if (waiting !== undefined && waiting.offset === message.offset) waiting.settle(base64ToBytes(message.base64));
      return;
    }
    if (message.t === "abort") {
      uploads.get(message.id)?.abort.abort();
      return;
    }
    if (message.t !== "request") return;
    const pathname = new URL(message.url).pathname;
    // A signed link's token is its credential: the log names the kind of path, not the link.
    const name = `${message.method} ${isAssetPath(pathname) ? "/api/assets/…" : isUploadPath(pathname) ? "/api/attachments/upload/…" : pathname}`;
    const source = message.upload === undefined ? undefined : sourceOf(message.id);
    const link = linkFor(message.url);
    // A computer this browser is not paired with (forgotten while a tab still names it): nothing to ask.
    const asked = link === undefined ? Promise.resolve(notFound(pathname)) : answer(message, link, source);
    void asked.finally(() => uploads.delete(message.id)).then(
      (result) => {
        recordCall("http", name, result.status < 400 ? "answered" : "refused");
        send({ t: "response", id: message.id, ...result });
      },
      (error: unknown) => {
        console.warn(`Cupola: ${name} could not be answered.`, error);
        recordCall("http", name, "refused");
        send({
          t: "response",
          id: message.id,
          ...json(503, {
            _tag: "EnvironmentInternalError",
            message: NOT_RUNNING,
          }),
        });
      },
    );
  });
}
