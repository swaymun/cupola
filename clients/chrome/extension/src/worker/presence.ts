/**
 * This browser's presence on the paired computer (`POST /api/v1/push/presence`,
 * clients/t3/cupola/modules/presence): while a Cupola app tab is the focused tab of the focused
 * window, the worker reports `foreground` and repeats it before the host's 45 s window ends; when
 * that stops (another tab, another app, the tab closed, the computer forgotten) it reports
 * `background` once. Nothing runs while no Cupola tab is focused.
 *
 * The report is a device-signed action (`wonder-action-v1`, as the phone signs it): action
 * `push.presence`, target the route, the body hash of `["<state>"]`, bound to the session's CSRF
 * token, expected state `active`. No conversation is named: the whole computer counts as seen.
 *
 * What the host does with it: it stops pushes to this browser's own registrations while it is in
 * the foreground. Whether a focused desktop also quiets the phones is the host's rule (the
 * presence table is per device today), not this file's.
 */
import { actionTranscript, sha256, toBase64Url, toHex, utf8 } from "@cupola/link";

import type { HostConnection } from "./host/connection.ts";
import { canonicalJson } from "./host/approval.ts";

export const PRESENCE_PATH = "/api/v1/push/presence";
const PRESENCE_ACTION = "push.presence";
/** The host keeps a foreground report for 45 s; it is repeated well before that. */
export const PRESENCE_REPEAT_MS = 30_000;

export type PresenceState = "foreground" | "background";

/** The last report and the host's answer, for diagnostics and the browser spec. */
export interface PresenceReport {
  readonly state: PresenceState;
  readonly status: number;
  readonly atMs: number;
  readonly reports: number;
}

/** The signed body of one presence report. */
export async function presenceBody(
  state: PresenceState,
  signer: ReturnType<HostConnection["approvalSigner"]>,
  clock: { readonly now: () => number; readonly nonce: () => string } = {
    now: Date.now,
    nonce: () => toBase64Url(crypto.getRandomValues(new Uint8Array(18))),
  },
): Promise<{ readonly state: PresenceState; readonly actionNonce: string; readonly issuedAtMs: number; readonly signature: string }> {
  const actionNonce = clock.nonce();
  const issuedAtMs = clock.now();
  const transcript = actionTranscript({
    action: PRESENCE_ACTION,
    target: PRESENCE_PATH,
    bodySha256: toHex(await sha256(utf8(canonicalJson([state])))),
    actionNonce,
    sessionBinding: signer.csrfToken,
    deviceId: signer.deviceId,
    hostInstallationId: signer.hostInstallationId,
    issuedAtMs,
    expectedState: "active",
  });
  return { state, actionNonce, issuedAtMs, signature: await signer.sign(transcript) };
}

/** True for a Cupola app tab (the chats), not the new tab or the pairing page. */
export function isAppTab(url: string | undefined, extensionOrigin: string): boolean {
  if (url === undefined) return false;
  return url === `${extensionOrigin}/index.html` || url.startsWith(`${extensionOrigin}/index.html#`) || url.startsWith(`${extensionOrigin}/index.html?`);
}

export interface PresenceHost {
  /** The paired computer's connection when it is connected. */
  readonly connection: () => HostConnection | undefined;
  readonly subscribe: (listener: () => void) => () => void;
}

let lastReport: PresenceReport | undefined;

export function presenceReport(): PresenceReport | undefined {
  return lastReport;
}

/** Follows window and tab focus and reports presence while a Cupola tab is focused. */
export function servePresence(host: PresenceHost): void {
  const origin = chrome.runtime.getURL("").replace(/\/$/, "");
  /** What the computer was last told, on which connection. */
  let told: { readonly state: PresenceState; readonly connection: HostConnection } | undefined;
  let repeat: ReturnType<typeof setTimeout> | undefined;
  let checking: Promise<void> = Promise.resolve();
  let reports = 0;

  const focused = async (): Promise<boolean> => {
    try {
      const window = await chrome.windows.getLastFocused();
      if (window.focused !== true || window.id === undefined) return false;
      const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
      return isAppTab(tab?.url ?? tab?.pendingUrl, origin);
    } catch {
      return false;
    }
  };

  const report = async (connection: HostConnection, state: PresenceState) => {
    try {
      const body = await presenceBody(state, connection.approvalSigner());
      const answer = await connection.request("POST", PRESENCE_PATH, body);
      reports += 1;
      lastReport = { state, status: answer.status, atMs: Date.now(), reports };
      if (answer.status !== 200) console.warn(`Cupola: the computer answered presence with ${answer.status}.`);
    } catch (error) {
      console.warn("Cupola: presence could not be reported.", error);
    }
  };

  const check = async () => {
    clearTimeout(repeat);
    repeat = undefined;
    const connection = host.connection();
    const state: PresenceState = (await focused()) ? "foreground" : "background";
    if (connection === undefined || connection.state.phase !== "connected") {
      told = undefined;
      return;
    }
    if (state === "foreground") {
      await report(connection, "foreground");
      told = { state, connection };
      repeat = setTimeout(recheck, PRESENCE_REPEAT_MS);
      return;
    }
    // Background is said once, and only to a computer that was told foreground.
    if (told?.state === "foreground" && told.connection === connection) await report(connection, "background");
    told = { state, connection };
  };

  // One check at a time, in order.
  const recheck = () => {
    checking = checking.then(check, check);
  };

  chrome.windows.onFocusChanged.addListener(recheck);
  chrome.tabs.onActivated.addListener(recheck);
  chrome.tabs.onRemoved.addListener(recheck);
  chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
    if (tab.active === true && change.url !== undefined) recheck();
  });
  host.subscribe(recheck);
  recheck();
}
