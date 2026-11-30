// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 of the action's body.
/**
 * A consequential action a paired device signs with its device key (`wonder-action-v1`): the
 * fields a request carries, the hash of its body, and the check every such route makes.
 *
 * Ported from crates/wonderd/src/lib.rs (`SignedActionFields`, `action_body_sha256`,
 * `verify_signed_action`). This is the host's one copy: `relay`, `devices`, `push`, `presence`,
 * `live-activity` and `t3-socket` verify their device-signed actions with it.
 */
import * as NodeCrypto from "node:crypto";

import { Pairing, nowMs } from "@cupola/module-rpc-core/pairingState";
import { Decode, type Http, Serde, State } from "@cupola/module-rpc-core";
import { Devices } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** crates/wonderd/src/lib.rs SignedActionFields (`serde(rename_all = "camelCase")`, every field optional). */
export interface SignedActionFields {
  readonly actionNonce: string | undefined;
  readonly issuedAtMs: bigint | undefined;
  readonly signature: string | undefined;
}

/** The fields of `SignedActionFields`, for a request struct that flattens them. */
export const signedActionFields = {
  actionNonce: Decode.option(Schema.String),
  issuedAtMs: Decode.option(Decode.U64),
  signature: Decode.option(Schema.String),
};

/** `SignedActionFields` as a body of its own (`Json<SignedActionFields>`). */
export const SignedActionFields = Schema.Struct(signedActionFields);

/** What `verify_signed_action` refuses with; the routes answer 401 with these words. */
export type SignedActionRefusal =
  | "signed action fields are required"
  | "signed action is stale"
  | "invalid action signature"
  | "action replay state unavailable"
  | "signed action was already used";

/** crates/wonderd/src/lib.rs action_body_sha256: SHA-256, in hex, of the JSON text of the body as a `Value` (keys in byte order). */
export function actionBodySha256(value: Serde.Writable): string {
  return NodeCrypto.createHash("sha256").update(Serde.toStringSorted(value), "utf8").digest("hex");
}

/** A signed action is refused once its issue time is this far from the host's clock. */
const MAX_CLOCK_DIFFERENCE_MS = 60_000n;

/**
 * crates/wonderd/src/lib.rs verify_signed_action. The refusal's words on failure (the routes
 * answer them with 401). A nonce is claimed only by a signature that verified, and only once.
 */
export const makeVerifySignedAction = Effect.gen(function* () {
  const state = yield* State.HostState;
  const pairing = yield* Pairing;
  const devices = yield* Devices.DeviceStore;
  return Effect.fn("verifySignedAction")(function* (
    device: Http.AuthenticatedDevice,
    action: string,
    target: string,
    bodySha256: string,
    fields: SignedActionFields,
    expectedState: string,
  ) {
    const refused = (message: SignedActionRefusal): Result.Result<void, SignedActionRefusal> => Result.fail(message);
    const { actionNonce, issuedAtMs, signature } = fields;
    if (actionNonce === undefined || actionNonce === "") return refused("signed action fields are required");
    if (issuedAtMs === undefined) return refused("signed action fields are required");
    if (signature === undefined || signature === "") return refused("signed action fields are required");
    const now = yield* nowMs;
    const difference = issuedAtMs > now ? issuedAtMs - now : now - issuedAtMs;
    if (difference > MAX_CLOCK_DIFFERENCE_MS) return refused("signed action is stale");
    const verified = yield* pairing.use((held) =>
      held.protocol.verifyActionSignature(
        device.deviceId,
        {
          action,
          target,
          bodySha256,
          actionNonce,
          sessionBinding: device.sessionBinding,
          deviceId: device.deviceId,
          hostInstallationId: state.hostInstallationId,
          issuedAtMs,
          expectedState,
        },
        signature,
      ),
    );
    if (Result.isFailure(verified)) return refused("invalid action signature");
    const claimed = yield* Effect.result(devices.claimActionNonce(actionNonce, String(yield* nowMs)));
    if (Result.isFailure(claimed)) return refused("action replay state unavailable");
    if (!claimed.success) return refused("signed action was already used");
    return Result.succeed(undefined);
  });
});
