/**
 * The check of a signed `runtime-request.respond` (docs/protocol/RPC.md, "T3 socket": "Approval
 * signature"): the rules of every device-signed action (`verify_signed_action`, which the relay
 * module exports), with this contract's refusals.
 */
import { makeVerifySignedAction } from "@cupola/module-relay/signedAction";
import type { Http, Protocol } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { EXPECTED_STATE, RESPOND_ACTION, type SignedRespond } from "./frames.ts";
import * as Refusals from "./refusals.ts";

/** `verify_signed_action`'s refusal, as this contract answers it. */
function refusalFor(words: string): Protocol.RpcError {
  switch (words) {
    case "signed action is stale":
      return Refusals.approvalSignatureStale();
    case "signed action was already used":
      return Refusals.approvalNonceUsed();
    case "action replay state unavailable":
      return Refusals.unavailable();
    default:
      // "signed action fields are required" (an empty nonce or signature) and "invalid action signature".
      return Refusals.approvalSignatureInvalid();
  }
}

/** The refusal, or undefined once the signature verified and its nonce was claimed. */
export type VerifyApproval = (
  device: Http.AuthenticatedDevice,
  approval: SignedRespond,
) => Effect.Effect<Protocol.RpcError | undefined>;

export const makeVerifyApproval = Effect.gen(function* () {
  const verifySignedAction = yield* makeVerifySignedAction;
  const verify: VerifyApproval = Effect.fn("t3Socket.verifyApproval")(function* (device, approval) {
    const verified = yield* verifySignedAction(
      device,
      RESPOND_ACTION,
      approval.target,
      approval.bodySha256,
      { actionNonce: approval.actionNonce, issuedAtMs: approval.issuedAtMs, signature: approval.signature },
      EXPECTED_STATE,
    );
    return Result.isFailure(verified) ? refusalFor(verified.failure) : undefined;
  });
  return verify;
});
