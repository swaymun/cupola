// Signed transcripts, byte for byte as crates/wonder-api/src/pairing.rs builds
// them: UTF-8 fields joined by a single LF, no trailing LF, integers in decimal.

import { sha256, toHex, utf8, type Bytes } from "./encoding.ts";

export const SESSION_DOMAIN = "wonder-session-v1";
export const ACTION_DOMAIN = "wonder-action-v1";

/** The challenge the host returns from a pairing claim, refresh-challenge or `auth.challenge`. */
export interface Challenge {
  challengeId: string;
  deviceId: string;
  nonce: string;
  origin: string;
  hostInstallationId: string;
  offerId?: string;
  issuedAtMs: number | bigint;
  expiresAtMs: number | bigint;
}

/** Fields of a `wonder-action-v1` transcript, in the host's order. */
export interface ActionFields {
  action: string;
  /** The request path, e.g. `/api/v1/approvals/<id>/resolve`. */
  target: string;
  /** Lower-case hex SHA-256 of the action's canonical JSON; see {@link bodySha256Hex}. */
  bodySha256: string;
  actionNonce: string;
  /** The session's CSRF token. */
  sessionBinding: string;
  deviceId: string;
  hostInstallationId: string;
  issuedAtMs: number | bigint;
  expectedState: string;
}

const U64_MAX = (1n << 64n) - 1n;

/** A u64 written as Rust's `u64::to_string` writes it. */
export function u64Text(value: number | bigint): string {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError("Not a safe integer");
  const big = BigInt(value);
  if (big < 0n || big > U64_MAX) throw new RangeError("Not a u64");
  return big.toString();
}

function join(fields: readonly string[]): Bytes {
  return utf8(fields.join("\n"));
}

/** `wonder-session-v1` bytes the device signs to open or renew a session. */
export function sessionTranscript(challenge: Challenge): Bytes {
  return join([
    SESSION_DOMAIN,
    challenge.deviceId,
    challenge.challengeId,
    challenge.nonce,
    challenge.origin,
    challenge.hostInstallationId,
    u64Text(challenge.issuedAtMs),
    u64Text(challenge.expiresAtMs),
  ]);
}

/** `wonder-action-v1` bytes for a consequential action. */
export function actionTranscript(fields: ActionFields): Bytes {
  if (!/^[0-9a-f]{64}$/.test(fields.bodySha256)) throw new TypeError("bodySha256 must be 64 lower-case hex digits");
  return join([
    ACTION_DOMAIN,
    fields.action,
    fields.target,
    fields.bodySha256,
    fields.actionNonce,
    fields.sessionBinding,
    fields.deviceId,
    fields.hostInstallationId,
    u64Text(fields.issuedAtMs),
    fields.expectedState,
  ]);
}

/**
 * The six digits a person compares with `cupola pair`: the first 4 bytes of
 * SHA-256 of the session transcript as a big-endian unsigned integer, mod
 * 1 000 000, zero-padded (Protocol.swift, the host's protocol.ts).
 */
export async function verificationCode(challenge: Challenge): Promise<string> {
  const digest = await sha256(sessionTranscript(challenge));
  const value = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0) % 1_000_000;
  return value.toString().padStart(6, "0");
}

/** The code as a person reads it: two groups of three, `"042 917"`. */
export function verificationCodeDisplay(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * Compact JSON as the host's `serde_json` writes it: no spaces, `/` not escaped,
 * non-ASCII as UTF-8, control characters as `\n`-style or lower-case `\u00xx`,
 * object keys in byte order (BTreeMap). Numbers must be safe integers: floats
 * have no single cross-language text, so they are refused.
 */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RangeError("canonicalJson takes integers only");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value === "string") {
    if (!value.isWellFormed()) throw new TypeError("Lone surrogate");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).sort(compareUtf8);
  return "{" + keys.map((key) => canonicalJson(key) + ":" + canonicalJson(value[key]!)).join(",") + "}";
}

function compareUtf8(a: string, b: string): number {
  const x = utf8(a), y = utf8(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

/** Lower-case hex SHA-256 of a canonical body: pass bytes, a string, or a JSON value. */
export async function bodySha256Hex(body: Uint8Array | string | { json: JsonValue }): Promise<string> {
  const bytes = body instanceof Uint8Array ? body : utf8(typeof body === "string" ? body : canonicalJson(body.json));
  return toHex(await sha256(bytes));
}
