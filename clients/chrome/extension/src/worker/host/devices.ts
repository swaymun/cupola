/**
 * Settings → Connections → "Phones and browsers" (app/phonesAndBrowsersSection.tsx): the paired
 * computer's devices and its pairing, over the sealed channel's `http.request` to the host's routes
 * for a paired device (clients/t3/cupola/modules/devices/README.md). They run the same host code as
 * `cupola pair`, `cupola pair --approve|--deny|--cancel`, `cupola allow CODE` and the owner's revoke.
 *
 * Approving a phone, allowing a browser and removing a device are signed with this browser's device
 * key (`wonder-action-v1`, as approvals are: approval.ts); the host refuses them unsigned.
 *
 * Every answer is either what the page shows or `{ ok: false, reason }` in plain words.
 */
import { actionTranscript, sha256, toBase64Url, toHex, utf8 } from "@cupola/link";

import type {
  DeviceAction,
  DeviceKind,
  DeviceList,
  PairedDevice,
  PairingOfferResult,
  WaitingDevice,
  WaitingDevices,
} from "../control.ts";
import type { ApprovalSigner } from "./approval.ts";
import type { HostAnswer } from "./upgrade.ts";

export type DeviceRequest = (method: string, path: string, body?: unknown) => Promise<HostAnswer>;

const NOT_ANSWERING = "Cupola on the computer didn't answer. Try again.";
const REFUSED_BROWSER =
  "Cupola on the computer didn't accept this from this browser. Update Cupola on the computer, or pair this browser again.";
const PAIR_AGAIN = "Pair the phone again for a new code.";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The host keeps times as milliseconds since the epoch, in text (`"1795853148037"`); RFC 3339 text for the page. */
function isoTime(value: unknown): string | null {
  const text = str(value);
  if (text === undefined) return null;
  const date = /^\d{1,16}$/.test(text) ? new Date(Number(text)) : new Date(text);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const kind = (value: unknown): DeviceKind => (value === "browser" || value === "tablet" ? value : "phone");

/** The host's own sentence (a plain-text refusal), when it wrote one a person can read. */
function hostSentence(answer: HostAnswer): string | undefined {
  return typeof answer.json === "string" && answer.json.trim() !== "" && answer.json.length <= 300 ? answer.json.trim() : undefined;
}

/** A refusal the routes share: an older computer (404 on the route itself), a refused session or signature. */
function common(answer: HostAnswer): string {
  if (answer.status === 401 || answer.status === 403) return REFUSED_BROWSER;
  if (answer.status === 404 || answer.status === 405) {
    return "Cupola on the computer is too old to do this from here. Update it with `cupola update`, then try again.";
  }
  return hostSentence(answer) ?? NOT_ANSWERING;
}

/** One `wonder-action-v1` signature's fields for `target`, over `body` (the host's `action_body_sha256` of a list of texts). */
async function signed(
  signer: ApprovalSigner,
  action: string,
  target: string,
  body: ReadonlyArray<string>,
): Promise<{ readonly actionNonce: string; readonly issuedAtMs: number; readonly signature: string }> {
  const actionNonce = toBase64Url(crypto.getRandomValues(new Uint8Array(18)));
  const issuedAtMs = Date.now();
  const transcript = actionTranscript({
    action,
    target,
    bodySha256: toHex(await sha256(utf8(JSON.stringify(body)))),
    actionNonce,
    sessionBinding: signer.csrfToken,
    deviceId: signer.deviceId,
    hostInstallationId: signer.hostInstallationId,
    issuedAtMs,
    expectedState: "active",
  });
  return { actionNonce, issuedAtMs, signature: await signer.sign(transcript) };
}

export async function listDevices(request: DeviceRequest, thisDeviceId: string | undefined): Promise<DeviceList> {
  const answer = await request("GET", "/api/v1/devices");
  if (answer.status !== 200 || !Array.isArray(answer.json)) return { ok: false, reason: common(answer) };
  const devices: Array<PairedDevice> = [];
  for (const item of answer.json) {
    const entry = record(item);
    const id = str(entry?.id);
    if (entry === undefined || id === undefined || entry.revokedAt !== null) continue;
    devices.push({
      id,
      label: str(entry.label) ?? "A device",
      kind: kind(entry.kind),
      lastSeenAt: isoTime(entry.lastSeenAt),
      createdAt: isoTime(entry.createdAt),
      thisBrowser: id === thisDeviceId,
    });
  }
  return { ok: true, devices };
}

export async function createOffer(request: DeviceRequest): Promise<PairingOfferResult> {
  const answer = await request("POST", "/api/v1/devices/pairing/offers");
  const body = record(answer.json);
  const offerId = str(body?.offerId);
  const url = str(body?.url);
  const code = str(body?.humanCode);
  const expiresAtMs = typeof body?.expiresAtMs === "number" ? body.expiresAtMs : undefined;
  if (answer.status !== 201 || offerId === undefined || url === undefined || code === undefined || expiresAtMs === undefined) {
    return { ok: false, reason: answer.status === 503 ? (hostSentence(answer) ?? NOT_ANSWERING) : common(answer) };
  }
  return { ok: true, offerId, url, code: code.toUpperCase(), expiresAtMs, network: body?.network === "home" ? "home" : "main" };
}

export async function cancelOffer(request: DeviceRequest, offerId: string): Promise<DeviceAction> {
  const answer = await request("POST", `/api/v1/devices/pairing/offers/${encodeURIComponent(offerId)}/cancel`);
  // An offer already gone is fine, as `cupola pair --cancel` says.
  if (answer.status === 204 || (answer.status === 404 && answer.json === null)) return { ok: true };
  return { ok: false, reason: common(answer) };
}

export async function waitingDevices(request: DeviceRequest): Promise<WaitingDevices> {
  const answer = await request("GET", "/api/v1/devices/pairing/pending");
  if (answer.status !== 200 || !Array.isArray(answer.json)) return { ok: false, reason: common(answer) };
  const waiting: Array<WaitingDevice> = [];
  for (const item of answer.json) {
    const entry = record(item);
    const deviceId = str(entry?.deviceId);
    const offerId = str(entry?.offerId);
    if (entry === undefined || deviceId === undefined || offerId === undefined) continue;
    waiting.push({
      deviceId,
      offerId,
      label: str(entry.label) ?? "A phone",
      kind: kind(entry.kind),
      expiresAtMs: typeof entry.expiresAtMs === "number" ? entry.expiresAtMs : 0,
    });
  }
  return { ok: true, waiting };
}

/** `cupola pair --approve ID --code CODE`. */
export async function approveDevice(request: DeviceRequest, signer: ApprovalSigner, deviceId: string, typed: string): Promise<DeviceAction> {
  const code = typed.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) return { ok: false, reason: "Type the six-digit code the phone shows." };
  const target = `/api/v1/devices/pairing/pending/${deviceId}/confirm`;
  const answer = await request("POST", target, { code, ...(await signed(signer, "pairing.confirm", target, [code])) });
  if (answer.status === 204) return { ok: true };
  const error = record(answer.json)?.error;
  if (error === "verification_mismatch") {
    return { ok: false, reason: "That code doesn't match the one on the phone. Check the six digits it shows and try again." };
  }
  if (error === "verification_withdrawn") {
    return { ok: false, ended: true, reason: `The code didn't match three times, so this request was withdrawn. ${PAIR_AGAIN}` };
  }
  if (answer.status === 404 || answer.status === 410) {
    return { ok: false, ended: true, reason: `This phone isn't waiting anymore. ${PAIR_AGAIN}` };
  }
  return { ok: false, reason: common(answer) };
}

/** `cupola pair --deny ID`. */
export async function declineDevice(request: DeviceRequest, deviceId: string): Promise<DeviceAction> {
  const answer = await request("POST", `/api/v1/devices/pairing/pending/${encodeURIComponent(deviceId)}/reject`);
  if (answer.status === 204 || answer.status === 404 || answer.status === 410) return { ok: true };
  return { ok: false, reason: common(answer) };
}

const RELOAD = "Reload Cupola's connect page in the other browser for a new code.";

/** `cupola allow CODE`, with the wording `cupola allow` uses (cli/src/allow.ts). */
export async function allowBrowser(request: DeviceRequest, signer: ApprovalSigner, typed: string): Promise<DeviceAction> {
  const code = typed.replace(/\D/g, "");
  if (code === "") return { ok: false, reason: "Type the code the other browser's connect page shows." };
  const target = "/api/v1/devices/pairing/allow";
  const answer = await request("POST", target, { code, ...(await signed(signer, "pairing.allow", target, [code])) });
  const body = record(answer.json);
  if (answer.status === 200) return { ok: true, ...(str(body?.label) === undefined ? {} : { label: str(body?.label)! }) };
  switch (body?.error) {
    case "local_code_mismatch": {
      const left = typeof body.triesLeft === "number" ? body.triesLeft : 0;
      return left > 0
        ? { ok: false, reason: `That code doesn't match the one the other browser shows. Check it and try again (${left} ${left === 1 ? "try" : "tries"} left).` }
        : { ok: false, reason: `That code didn't match too many times, so the other browser's request was closed. ${RELOAD}` };
    }
    case "local_code_malformed":
      return { ok: false, reason: "That isn't a Cupola connect code. Type the digits the other browser's connect page shows." };
    case "no_local_request":
      return { ok: false, reason: `No browser is waiting to connect. ${RELOAD}` };
    case "local_code_expired":
      return { ok: false, reason: `That code expired. ${RELOAD}` };
    case "local_code_used":
      return { ok: false, reason: "That code was already used: the other browser is connected." };
    case "local_code_replaced":
      return { ok: false, reason: "The other browser has a newer code: its page was reloaded. Type the code it shows now." };
    case "local_code_ended":
      return { ok: false, reason: `That browser's request was closed. ${RELOAD}` };
  }
  return { ok: false, reason: common(answer) };
}

/** The owner's revoke of any device, as a signed `device.remove`. */
export async function removeDevice(request: DeviceRequest, signer: ApprovalSigner, deviceId: string): Promise<DeviceAction> {
  const target = `/api/v1/devices/${deviceId}/remove`;
  const answer = await request("POST", target, await signed(signer, "device.remove", target, []));
  if (answer.status === 204) return { ok: true };
  if (answer.status === 404 && answer.json === null) return { ok: true };
  return { ok: false, reason: common(answer) };
}
