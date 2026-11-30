/**
 * The signature the computer asks of an approval or a question's answer (docs/protocol/RPC.md,
 * "T3 socket": "Approval signature"). T3's web app sends `runtime-request.respond` as any other
 * command; the host forwards it to T3 only with this browser's `wonder-action-v1` signature in the
 * Request header `x-cupola-approval`, bound to the connection's session, and removes the header
 * before T3 reads the frame. The tunnel adds it here, with the paired device key.
 */
import { actionTranscript, sha256, toBase64Url, toHex, utf8 } from "@cupola/link";

export const APPROVAL_HEADER = "x-cupola-approval";
export const RESPOND_ACTION = "runtime-request.respond";
const DISPATCH_COMMAND = "orchestration.dispatchCommand";
const EXPECTED_STATE = "pending";

/** What a signature is bound to, and the paired device key's signature over a transcript. */
export interface ApprovalSigner {
  readonly deviceId: string;
  readonly hostInstallationId: string;
  /** The session's CSRF token, as the connection signed in with it. */
  readonly csrfToken: string;
  /** Raw `r||s`, unpadded base64url. */
  readonly sign: (transcript: Uint8Array) => Promise<string>;
}

type JsonObject = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** RFC 8785 (JCS) of a value `JSON.parse` returned, as the host hashes the payload it parsed. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** One percent-encoded path segment: everything except `A-Z a-z 0-9 - . _ ~`. */
function segment(value: string): string {
  let out = "";
  for (const byte of utf8(value)) {
    const char = String.fromCharCode(byte);
    out += /^[A-Za-z0-9\-_.~]$/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** The payload of a frame that needs a signature, or undefined. */
export function respondPayload(frame: unknown): JsonObject | undefined {
  if (!isObject(frame) || frame._tag !== "Request" || frame.tag !== DISPATCH_COMMAND) return undefined;
  const payload = frame.payload;
  return isObject(payload) && payload.type === RESPOND_ACTION ? payload : undefined;
}

/** The `wonder-action-v1` bytes the device key signs for one respond. */
export async function respondTranscript(
  payload: JsonObject,
  signer: Pick<ApprovalSigner, "deviceId" | "hostInstallationId" | "csrfToken">,
  actionNonce: string,
  issuedAtMs: number,
): Promise<Uint8Array> {
  return actionTranscript({
    action: RESPOND_ACTION,
    target: `/t3/threads/${segment(String(payload.threadId))}/runtime-requests/${segment(String(payload.requestId))}`,
    bodySha256: toHex(await sha256(utf8(canonicalJson(payload)))),
    actionNonce,
    sessionBinding: signer.csrfToken,
    deviceId: signer.deviceId,
    hostInstallationId: signer.hostInstallationId,
    issuedAtMs,
    expectedState: EXPECTED_STATE,
  });
}

/** 18 random bytes, unpadded base64url: the contract asks for at least 16. */
const randomNonce = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(18)));

/**
 * `frame` (a parsed Request) with this browser's signature in its headers, replacing any
 * `x-cupola-approval` it carried, as text; undefined when the frame is not a respond that names
 * its thread and request (it is sent as it is, and the host answers for it).
 */
export async function signRespond(
  frame: unknown,
  signer: ApprovalSigner,
  clock: { readonly now: () => number; readonly nonce: () => string } = { now: Date.now, nonce: randomNonce },
): Promise<string | undefined> {
  const payload = respondPayload(frame);
  if (payload === undefined || typeof payload.threadId !== "string" || typeof payload.requestId !== "string") {
    return undefined;
  }
  const actionNonce = clock.nonce();
  const issuedAtMs = clock.now();
  const signature = await signer.sign(await respondTranscript(payload, signer, actionNonce, issuedAtMs));
  const carried = (frame as { readonly headers?: unknown }).headers;
  const headers = (Array.isArray(carried) ? carried : []).filter(
    (pair) => !(Array.isArray(pair) && typeof pair[0] === "string" && pair[0].toLowerCase() === APPROVAL_HEADER),
  );
  const approval = JSON.stringify({ actionNonce, issuedAtMs, expectedState: EXPECTED_STATE, signature });
  return JSON.stringify({ ...(frame as JsonObject), headers: [...headers, [APPROVAL_HEADER, approval]] });
}
