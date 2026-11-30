// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 of the signed command's payload.
/**
 * What the host does with one assembled frame a device sends for T3 (docs/protocol/RPC.md,
 * "T3 socket": "Frames the client sends", "Approval signature"): forward it, forward it without
 * its headers, or refuse it. `t3.socket` is never a generic forwarder: only the frames below pass.
 *
 * Frames are read with `JSON.parse`, as T3's own server reads them (Effect RPC's JSON
 * serialization), so the host and T3 always see the same tag, command type and payload: a
 * duplicate key means to both what it means to `JSON.parse`. A Request that is rewritten is
 * written from that same parsed value, and the signed payload is hashed from it.
 */
import * as NodeCrypto from "node:crypto";

import { Protocol } from "@cupola/module-rpc-core";

import { ALLOW_LISTS, APPROVAL_HEADER, DISPATCH_COMMAND, type Table } from "./allowList.ts";
import * as Refusals from "./refusals.ts";

/** The action a signed command's signature covers (`wonder-action-v1`). */
export const RESPOND_ACTION = "runtime-request.respond";
/** `expectedState` of every T3 approval: whether it is still pending is T3's answer. */
export const EXPECTED_STATE = "pending";

/** The device's signature over a `runtime-request.respond`, as the header carried it. */
export interface SignedRespond {
  /** `/t3/threads/<threadId>/runtime-requests/<requestId>` */
  readonly target: string;
  /** Lowercase hex SHA-256 of the command payload in RFC 8785 form. */
  readonly bodySha256: string;
  readonly actionNonce: string;
  readonly issuedAtMs: bigint;
  readonly signature: string;
}

export type Inspected =
  /** Written to T3's socket as `text`. */
  | { readonly _tag: "Forward"; readonly text: string }
  /** Written to T3's socket as `text` (the header removed) once `approval` verified. */
  | { readonly _tag: "Signed"; readonly text: string; readonly approval: SignedRespond }
  | { readonly _tag: "Refused"; readonly error: Protocol.RpcError };

const refused = (error: Protocol.RpcError): Inspected => ({ _tag: "Refused", error });

/** The frames besides a Request a client sends: forwarded byte for byte. */
const CLIENT_FRAMES: ReadonlySet<string> = new Set(["Ack", "Interrupt", "Ping", "Eof"]);
const REQUEST_KEYS: ReadonlySet<string> = new Set([
  "_tag",
  "id",
  "tag",
  "payload",
  "headers",
  "traceId",
  "spanId",
  "sampled",
]);

type JsonObject = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const has = (value: JsonObject, key: string): boolean => Object.hasOwn(value, key);

/** RFC 8785 (JCS) of a value `JSON.parse` returned: keys in UTF-16 order, ECMAScript numbers and strings. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const bodySha256 = (payload: unknown): string =>
  NodeCrypto.createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");

/** Each id is one percent-encoded path segment. */
export const respondTarget = (threadId: string, requestId: string): string =>
  `/t3/threads/${Protocol.segment(threadId)}/runtime-requests/${Protocol.segment(requestId)}`;

type Headers = ReadonlyArray<readonly [string, string]>;

const isHeaders = (value: unknown): value is Headers =>
  Array.isArray(value) &&
  value.every(
    (pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string",
  );

/** The well-formed Request, or undefined: a key missing, unknown or of another type. */
function readRequest(frame: JsonObject):
  | { readonly tag: string; readonly payload: unknown; readonly headers: Headers }
  | undefined {
  if (Object.keys(frame).some((key) => !REQUEST_KEYS.has(key))) return undefined;
  const { id, tag, headers } = frame;
  if (typeof id !== "string" || typeof tag !== "string" || !has(frame, "payload") || !isHeaders(headers)) {
    return undefined;
  }
  if (has(frame, "traceId") && typeof frame["traceId"] !== "string") return undefined;
  if (has(frame, "spanId") && typeof frame["spanId"] !== "string") return undefined;
  if (has(frame, "sampled") && typeof frame["sampled"] !== "boolean") return undefined;
  return { tag, payload: frame["payload"], headers };
}

const lowerAscii = (text: string): string => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/**
 * The signature a `runtime-request.respond` carries: `"missing"` without the header, undefined
 * when the header is not the signature object or the payload names no request to sign for.
 */
function readApproval(payload: JsonObject, headers: Headers): SignedRespond | "missing" | undefined {
  const carried = headers.filter(([name]) => lowerAscii(name) === APPROVAL_HEADER);
  if (carried.length === 0) return "missing";
  if (carried.length !== 1) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(carried[0]![1]);
  } catch {
    return undefined;
  }
  if (!isObject(parsed)) return undefined;
  const { actionNonce, issuedAtMs, expectedState, signature } = parsed;
  if (Object.keys(parsed).length !== 4 || expectedState !== EXPECTED_STATE) return undefined;
  if (typeof actionNonce !== "string" || typeof signature !== "string") return undefined;
  if (typeof issuedAtMs !== "number" || !Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return undefined;
  const { threadId, requestId } = payload;
  if (typeof threadId !== "string" || typeof requestId !== "string") return undefined;
  return {
    target: respondTarget(threadId, requestId),
    bodySha256: bodySha256(payload),
    actionNonce,
    issuedAtMs: BigInt(issuedAtMs),
    signature,
  };
}

/** Decides one assembled frame for a device of `table`. Size is the caller's check. */
export function inspect(table: Table, text: string): Inspected {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    return refused(Refusals.malformedFrame());
  }
  if (!isObject(frame)) return refused(Refusals.malformedFrame());
  const frameTag = frame["_tag"];
  if (typeof frameTag !== "string") return refused(Refusals.malformedFrame());
  if (CLIENT_FRAMES.has(frameTag)) return { _tag: "Forward", text };
  if (frameTag !== "Request") return refused(Refusals.frameNotAllowed(frameTag));

  const request = readRequest(frame);
  if (request === undefined) return refused(Refusals.malformedFrame());
  const allowed = ALLOW_LISTS[table];
  if (!allowed.tags.has(request.tag)) return refused(Refusals.tagNotAllowed(request.tag));

  // T3's clients never set headers; whatever a client sent is dropped, so T3 sees none.
  const forwarded = (): string => (request.headers.length === 0 ? text : JSON.stringify({ ...frame, headers: [] }));
  if (request.tag !== DISPATCH_COMMAND) return { _tag: "Forward", text: forwarded() };

  const payload = request.payload;
  const commandType = isObject(payload) && typeof payload["type"] === "string" ? payload["type"] : undefined;
  if (commandType === undefined || !isObject(payload) || !allowed.commands.has(commandType)) {
    return refused(Refusals.commandNotAllowed(commandType));
  }
  if (!allowed.signedCommands.has(commandType)) return { _tag: "Forward", text: forwarded() };

  const approval = readApproval(payload, request.headers);
  if (approval === "missing") return refused(Refusals.approvalSignatureRequired());
  if (approval === undefined) return refused(Refusals.approvalSignatureInvalid());
  return { _tag: "Signed", text: forwarded(), approval };
}
