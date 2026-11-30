/**
 * The messages a Cupola tab and the service worker exchange. SEAM.md describes them in prose;
 * this file is the source of truth for their shapes. Both sides import it and nothing else from
 * each other.
 */

/** Stands in for a computer's address. Nothing resolves it: `.invalid` never reaches a network. */
export const LINK_HOST_SUFFIX = ".cupola.invalid";
/** The computer the fixture link serves, and the one a tab treats as "this computer". */
export const LINK_PRIMARY_HTTP_URL = `http://this-computer${LINK_HOST_SUFFIX}`;
export const LINK_PRIMARY_WS_URL = `ws://this-computer${LINK_HOST_SUFFIX}`;

/** The link host of "this computer": the pairing the extension was set up with. */
export const PRIMARY_COMPUTER = "this-computer";

/**
 * Another paired computer's key (worker/host/computers.ts): one DNS label, so its link address is
 * `http://<key>.cupola.invalid` and T3's app keeps it as a saved environment of its own.
 */
export const COMPUTER_KEY = /^computer-[0-9a-f]{12}$/;

/** The computer a link address names: `this-computer` or another computer's key, else `undefined`. */
export function linkComputer(url: string | URL): string | undefined {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return undefined;
  }
  if (!hostname.endsWith(LINK_HOST_SUFFIX)) return undefined;
  const key = hostname.slice(0, -LINK_HOST_SUFFIX.length);
  return key === PRIMARY_COMPUTER || COMPUTER_KEY.test(key) ? key : undefined;
}

/** The link addresses of another paired computer, as T3's app saves the environment. */
export function computerLinkUrls(key: string): { readonly httpBaseUrl: string; readonly wsBaseUrl: string } {
  return { httpBaseUrl: `http://${key}${LINK_HOST_SUFFIX}/`, wsBaseUrl: `ws://${key}${LINK_HOST_SUFFIX}/` };
}

export function isLinkUrl(url: string | URL): boolean {
  try {
    return new URL(url).hostname.endsWith(LINK_HOST_SUFFIX);
  } catch {
    return false;
  }
}

/**
 * Where a tab shows a file from the computer: an address of the extension itself, which the
 * service worker answers with the file's bytes (worker/computerFiles.ts). A picture's `<img>`
 * cannot ask a port, and a link address reaches no network; `/computer-file/api/assets/<token>/<file>`
 * is T3's `/api/assets/<token>/<file>` on the paired computer, and
 * `/computer-file/@<key>/api/assets/<token>/<file>` the same on another paired computer.
 */
export const COMPUTER_FILE_PREFIX = "/computer-file";
const ASSET_PATH = /^\/api\/assets\/[^/]+\/[^/]+$/;

/**
 * The extension address for a link address that names one of T3's assets, or `undefined` for any
 * other address. `extensionOrigin` is `chrome-extension://<id>`.
 */
export function computerFileAddress(url: string, extensionOrigin: string): string | undefined {
  if (!url.startsWith("http")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const computer = linkComputer(parsed);
  if (computer === undefined || !ASSET_PATH.test(parsed.pathname)) return undefined;
  const which = computer === PRIMARY_COMPUTER ? "" : `/@${computer}`;
  // The fragment stays: T3 gives a page its theme there (`#t3-theme=…`), read by the page itself.
  return `${extensionOrigin}${COMPUTER_FILE_PREFIX}${which}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * `chrome.storage.session` key the worker keeps at every paired computer's key and connection phase
 * (`this-computer:connected computer-…:reconnecting`). Settings → Connections and the app's saved
 * environments (src/app/otherComputers.ts) listen for its changes.
 */
export const COMPUTERS_STATE_KEY = "cupolaComputersState";

/** One port per RPC session. It behaves like a WebSocket carrying text frames. */
export const RPC_PORT_NAME = "cupola.rpc";
/** One port per tab for request/response side channels. */
export const HTTP_PORT_NAME = "cupola.http";
/** One-shot `chrome.runtime.sendMessage` request for the worker's call log (tests, diagnostics). */
export const CALL_LOG_REQUEST = "cupola.call-log";

/** One-shot request for the state of the worker's connection to the computer (tests, diagnostics). */
export const LINK_STATE_REQUEST = "cupola.link-state";

/**
 * `chrome.storage.session` key the worker keeps at the connection's phase (`connecting`,
 * `connected`, `reconnecting`, `differentComputer`, `stopped`, or `none` with nothing paired). Pages listen for its
 * changes instead of asking the worker again and again.
 */
export const LINK_PHASE_KEY = "cupolaLinkPhase";

/**
 * `chrome.storage.session` key the worker keeps at a fingerprint of the chats the new tab and the
 * address bar list (worker/host/newChat.ts `recentChatsKey`): it changes when a chat starts, moves
 * or goes on the computer, from this browser, a phone or anywhere else. Pages showing recent chats
 * ask again when it changes (pages/control.ts `onChatsChange`).
 */
export const CHATS_KEY = "cupolaChatsKey";

/**
 * `chrome.storage.local` keys of what the computer's last good `server.getConfig` left
 * (worker/host/sideChannels.ts): the descriptor and T3's auth descriptor a tab starts from while the
 * computer is away. The app page's start gate (app/startGate.tsx) reads whether they are kept.
 */
export const DESCRIPTOR_KEY = "cupolaComputerDescriptor";
export const AUTH_KEY = "cupolaComputerAuth";

export interface LinkStateReport {
  readonly paired: boolean;
  readonly phase: "connecting" | "connected" | "reconnecting" | "differentComputer" | "stopped" | null;
  /** Sealed sockets that reached "connected" since the worker started. */
  readonly socketsConnected: number;
  /** T3 sockets the worker opened for itself and for tabs since it started (`t3.open`). */
  readonly t3SocketsOpened: number;
  /** The worker's kept T3 shell for the current connection: sockets, downloads and changes applied. */
  readonly shell: { readonly sockets: number; readonly shellSnapshots: number; readonly configReads: number; readonly shellChanges: number } | null;
  /** Liveness checks the computer answered on the current connection. */
  readonly pingsAnswered: number;
  /** Frames that arrived from the computer on the current connection: its answers, and what it sends unasked. */
  readonly framesHeard: number;
  /** What the toolbar button's badge counts now. */
  readonly pendingApprovals: number;
  /** The last presence report and the computer's HTTP answer. */
  readonly presence: { readonly state: "foreground" | "background"; readonly status: number; readonly atMs: number; readonly reports: number } | null;
}

export type RpcPortToWorker =
  | { readonly t: "open"; readonly url: string }
  | { readonly t: "frame"; readonly data: string }
  | { readonly t: "close"; readonly code: number; readonly reason: string };

export type RpcPortToTab =
  | { readonly t: "open" }
  | { readonly t: "frame"; readonly data: string }
  | { readonly t: "close"; readonly code: number; readonly reason: string };

export interface HttpPortRequest {
  readonly t: "request";
  readonly id: number;
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** A text body, or `null`: no body, or a binary body that follows by pull (`upload`). */
  readonly body: string | null;
  /**
   * A binary body (a file upload) the worker reads by range: it sends `pull` for the bytes it
   * wants next, and the tab answers each with one `body` message. The worker may ask for any range
   * again, so an upload resumes where the computer last acknowledged. Absent on text requests.
   */
  readonly upload?: HttpPortUpload;
}

export interface HttpPortUpload {
  readonly size: number;
  /** SHA-256 of the whole body, lowercase hex, computed in the tab. */
  readonly sha256: string;
  readonly contentType: string;
}

/** worker → tab: send `length` bytes of request `id`'s body from `offset`. */
export interface HttpPortPull {
  readonly t: "pull";
  readonly id: number;
  readonly offset: number;
  readonly length: number;
  /** Bytes the computer has acknowledged so far (the tab's progress). */
  readonly acknowledged: number;
}

/** tab → worker: the bytes a `pull` asked for, base64. */
export interface HttpPortBody {
  readonly t: "body";
  readonly id: number;
  readonly offset: number;
  readonly base64: string;
}

/** tab → worker: the tab no longer wants the answer to request `id` (its upload was cancelled). */
export interface HttpPortAbort {
  readonly t: "abort";
  readonly id: number;
}

export type HttpPortToWorker = HttpPortRequest | HttpPortBody | HttpPortAbort;
export type HttpPortToTab = HttpPortResponse | HttpPortPull;

/** Max bytes one `pull` asks for: the computer's sealed chunk limit (docs/protocol/RPC.md). */
export const UPLOAD_PULL_BYTES = 128 * 1024;

export interface HttpPortResponse {
  readonly t: "response";
  readonly id: number;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** JSON text, or base64 bytes when `bodyEncoding` is `base64`. */
  readonly body: string;
  readonly bodyEncoding?: "base64";
}

/** The tagged defect an RPC fails with when the link has no answer for a method. */
export interface MethodNotAvailable {
  readonly _tag: "CupolaMethodNotAvailable";
  readonly method: string;
  readonly message: string;
}

/** The tagged defect an RPC fails with when the link's answer does not match the contract. */
export interface LinkContractViolation {
  readonly _tag: "CupolaLinkContractViolation";
  readonly method: string;
  readonly message: string;
}

export interface CallLogEntry {
  readonly kind: "rpc" | "http";
  /** RPC method name, or `GET /path` for a side channel. */
  readonly name: string;
  readonly count: number;
  readonly outcome: "answered" | "refused";
  /** Milliseconds after the worker started when the first call arrived. */
  readonly firstAtMs: number;
}
