/**
 * The errors `t3.open`, `t3.send` and `t3.close` answer (docs/protocol/RPC.md, "T3 socket":
 * "Refusals", "Close and errors"). Each is a JSON-RPC error whose `data.body.error` names the
 * reason; the message is a plain sentence the client may show.
 */
import { Protocol, type Serde } from "@cupola/module-rpc-core";

import { MAX_INBOUND_FRAME_BYTES } from "./limits.ts";

const { codes, RpcError } = Protocol;
type RpcError = Protocol.RpcError;

const NOT_FROM_THIS_DEVICE = "This isn't available from this device.";

const refusal = (status: number, message: string, body: { readonly [key: string]: Serde.Value }): RpcError =>
  new RpcError(codes.forHttpStatus(status), message, { httpStatus: status, body });

export const tagNotAllowed = (tag: string): RpcError =>
  refusal(403, NOT_FROM_THIS_DEVICE, { error: "tag_not_allowed", tag });

export const commandNotAllowed = (commandType: string | undefined): RpcError =>
  refusal(403, NOT_FROM_THIS_DEVICE, { error: "command_not_allowed", commandType: commandType ?? null });

export const frameNotAllowed = (frameTag: string): RpcError =>
  refusal(403, NOT_FROM_THIS_DEVICE, { error: "frame_not_allowed", frameTag });

/** `-32602` with the reason in `data.body` and no route status: the frame never became a call. */
export const malformedFrame = (): RpcError =>
  new RpcError(codes.INVALID_PARAMS, "This isn't a message Cupola can pass on.", {
    body: { error: "malformed_frame" },
  });

export const approvalSignatureRequired = (): RpcError =>
  refusal(401, "Answer this request on a paired device that can sign it.", {
    error: "approval_signature_required",
  });

export const approvalSignatureInvalid = (): RpcError =>
  refusal(401, "The answer's signature doesn't match.", { error: "approval_signature_invalid" });

export const approvalSignatureStale = (): RpcError =>
  refusal(412, "This answer is out of date. Try again.", { error: "approval_signature_stale" });

export const approvalNonceUsed = (): RpcError =>
  refusal(409, "This answer was already sent.", { error: "approval_nonce_used" });

export const frameTooLarge = (): RpcError =>
  refusal(413, "This message is too large to send.", {
    error: "frame_too_large",
    maxBytes: MAX_INBOUND_FRAME_BYTES,
  });

export const socketNotOpen = (): RpcError =>
  refusal(404, "This connection is closed.", { error: "socket_not_open" });

export const socketClosed = (): RpcError =>
  refusal(410, "This connection is closed.", { error: "socket_closed" });

export const notASealedDevice = (method: string): RpcError =>
  new RpcError(codes.forHttpStatus(403), `Only a paired device's sealed connection can use \`${method}\`.`);

export const tooManySockets = (): RpcError =>
  new RpcError(codes.BUSY, "Too many chat connections are open at once. Close one, then try again.");

export const unavailable = (): RpcError =>
  new RpcError(codes.forHttpStatus(503), "Cupola is still starting on this computer. Try again shortly.");
