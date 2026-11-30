/**
 * Cupola's `pairing` module: pairing offers, codes and claims, pending enrollments, device
 * sessions and their renewal.
 *
 * `layer` adds the group's routes. The protocol is `@cupola/api` (`protocol.ts`, `transcript.ts`); the
 * host's state behind its lock is rpc-core's `pairingState.ts`. Ported from crates/wonderd/src/lib.rs (the pairing
 * handlers) and crates/wonder-api/src/pairing_protocol.rs.
 */
import { hostKey as loadHostKey } from "@cupola/module-rpc-core/hostKey";
import { Decode, Http, Origins, Protocol, Router, Serde, State } from "@cupola/module-rpc-core";
import { idPrefix, logDeviceAuthRefusal, pairingRefusalReason } from "@cupola/module-rpc-core/refusals";
import { Devices } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  challengeWire,
  type ClaimedDevice,
  claimedDeviceWire,
  csrfTokenHash,
  type DevicePublicKeyJwk,
  devicePublicKeyJwkWire,
  NEVER_EXPIRES_AT_MS,
  type PairingError,
  pairingOfferWire,
  type PendingEnrollment,
  sessionExpirationDeadline,
  sessionTokenHash,
} from "@cupola/api/protocol";
import {
  type HostPairingState,
  MAX_VERIFICATION_ATTEMPTS,
  nowMs,
  Pairing,
  PAIRING_CODE_MISMATCH,
  PAIRING_CODE_WITHDRAWN,
} from "@cupola/module-rpc-core/pairingState";

import { allowCommand, approvalProgramRuns, askOwner, localApprovalProgram } from "./localApproval.ts";
import { jwkThumbprint, type LocalRequest, LocalCodes } from "./localCode.ts";

export * as LocalCode from "./localCode.ts";
export * as HostState from "@cupola/module-rpc-core/pairingState";
export * as PairingProtocol from "@cupola/api/protocol";
export * as Transcript from "@cupola/api/transcript";

/** crates/wonderd/src/lib.rs MAX_PUBLIC_PAIRING_BODY_BYTES: the largest body the unauthenticated pairing routes read. */
export const MAX_PUBLIC_PAIRING_BODY_BYTES = 16 * 1024;

/** The origin a loopback offer names while the main route has none: this computer. */
export const LOOPBACK_OFFER_ORIGIN = "https://localhost";

const NO_STORE: Http.HeaderList = [["cache-control", "no-store"]];

/** crates/wonderd/src/lib.rs pairing_error_response */
export function pairingErrorResponse(error: PairingError): Http.HostResponse {
  if (error.reason === "ConfirmationRequired") {
    return Http.jsonValue(409, { error: "confirmation_required" });
  }
  let status: number;
  switch (error.reason) {
    case "BindingMismatch":
    case "SessionExpired":
      status = 401;
      break;
    case "NotFound":
    case "ChallengeNotFound":
    case "SessionNotFound":
      status = 404;
      break;
    case "Expired":
    case "ChallengeExpired":
    case "AlreadyConsumed":
    case "ChallengeReplayed":
      status = 410;
      break;
    default:
      status = 400;
  }
  return Http.jsonValue(status, { error: "pairing_failed" }, NO_STORE);
}

/** Rust `char::is_control`: the Unicode category Cc. */
const hasControl = (text: string): boolean => /\p{Cc}/u.test(text);

/** crates/wonderd/src/lib.rs valid_device_label */
export function validDeviceLabel(label: string): boolean {
  const trimmed = Protocol.rustTrim(label);
  return trimmed !== "" && [...trimmed].length <= 160 && !hasControl(trimmed);
}

/**
 * crates/wonderd/src/lib.rs device_model. A reported hardware model worth keeping: short and
 * plain ("iPhone17,2"). Anything else is dropped rather than refusing the pairing.
 */
export function deviceModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = Protocol.rustTrim(model);
  return trimmed !== "" && Buffer.byteLength(trimmed, "utf8") <= 64 && /^[A-Za-z0-9,.\-_ ]+$/.test(trimmed)
    ? trimmed
    : undefined;
}

/** crates/wonderd/src/lib.rs device_kind, for the pending list (the `devices` module has the same rule). */
function deviceKind(model: string | undefined): "phone" | "tablet" | "browser" {
  if (model === undefined) return "phone";
  const trimmed = Protocol.rustTrim(model);
  if (trimmed.startsWith("iPad")) return "tablet";
  const lowered = trimmed.replace(/[A-Z]/g, (char) => char.toLowerCase());
  return ["chrome", "chromium", "edge", "firefox", "safari", "brave", "opera"].includes(lowered)
    ? "browser"
    : "phone";
}

/** crates/wonder-api/src/pairing_protocol.rs DevicePublicKeyJwk, as serde reads it (unknown fields ignored). */
const DevicePublicKeyJwkDe = Schema.Struct({
  kty: Schema.String,
  crv: Schema.String,
  x: Schema.String,
  y: Schema.String,
});

/** crates/wonderd/src/lib.rs default_session_expiration */
const defaultSessionExpiration = (): string => "1d";

/** crates/wonderd/src/lib.rs ClaimRequest */
const ClaimRequest = Schema.Struct({
  offerId: Schema.String,
  secret: Schema.String,
  publicKey: DevicePublicKeyJwkDe,
  label: Schema.String,
  model: Decode.option(Schema.String),
  sessionExpiration: Decode.withDefault(Schema.String, defaultSessionExpiration),
});

/** crates/wonderd/src/lib.rs PairingCodeRequest */
const PairingCodeRequest = Schema.Struct({
  humanCode: Schema.String,
  publicKey: DevicePublicKeyJwkDe,
  label: Schema.String,
  model: Decode.option(Schema.String),
  sessionExpiration: Decode.withDefault(Schema.String, defaultSessionExpiration),
});

/** `POST /api/v1/pairing/local`: a claim without a link (localApproval.ts, localCode.ts). */
const LocalClaimRequest = Schema.Struct({
  publicKey: DevicePublicKeyJwkDe,
  label: Schema.String,
  model: Decode.option(Schema.String),
  sessionExpiration: Decode.withDefault(Schema.String, defaultSessionExpiration),
});

/** `POST /api/v1/pairing/local` from a browser waiting for `cupola allow`: how its request stands. */
const LocalCheckRequest = Schema.Struct({
  check: Schema.Boolean,
  publicKey: DevicePublicKeyJwkDe,
});

/** `POST /api/v1/pairing/local/allow`: the code `cupola allow` was given. */
const LocalAllowRequest = Schema.Struct({ code: Schema.String });

/** crates/wonderd/src/lib.rs SessionRefreshChallengeRequest */
const SessionRefreshChallengeRequest = Schema.Struct({
  deviceId: Schema.String,
});

/** crates/wonderd/src/lib.rs SessionRequest */
const SessionRequest = Schema.Struct({
  challengeId: Schema.String,
  signature: Schema.String,
});

/** crates/wonderd/src/lib.rs EnrollmentConfirmation (without the `dev-pairing` test feature) */
const EnrollmentConfirmation = Decode.strict({ code: Decode.option(Schema.String) });

const routes = Effect.gen(function* () {
  const router = yield* Router.HostRouter;
  const config = yield* State.HostConfig;
  const state = yield* State.HostState;
  const homeRoutes = yield* State.HomeRoutes;
  const pairing = yield* Pairing;
  const devices = yield* Devices.DeviceStore;

  const localOnly = (context: Router.RouteContext): Http.HostResponse | undefined =>
    context.authority.localOwner ? undefined : Http.missingExtension("wonderd::LocalOwnerAuthority");

  /** crates/wonderd/src/lib.rs current_public_origin: the primary origin pairing offers use. */
  const currentPublicOrigin = Effect.map(router.trustedOrigins, (trusted) =>
    trusted.find((entry) => entry.kind !== "relay")?.origin,
  );

  /**
   * crates/wonderd/src/lib.rs confirm_enrollment, after the owner's decision: saves the device,
   * replaces its earlier rows, and confirms the enrollment. Called with the pairing lock held.
   */
  const confirmPending = Effect.fn("pairing.confirmPending")(function* (
    held: HostPairingState,
    deviceId: string,
    pending: PendingEnrollment,
    confirmedAtMs: bigint,
  ) {
      const key = Serde.toStringOrdered(devicePublicKeyJwkWire(pending.publicKey));
      const unsaved = (): Http.HostResponse =>
        Http.text(500, "Could not save this phone. Try confirming again.");
      const saved = yield* Effect.result(
        devices.upsertOwnerDeviceWithExpiration(
          deviceId,
          pending.label,
          key,
          Option.map(pending.sessionExpiresAtMs, Number),
          String(yield* nowMs),
        ),
      );
      if (Result.isFailure(saved)) return unsaved();
      // The same phone pairing again replaces its earlier row, not adds a second.
      const replaced = yield* Effect.result(
        devices.replaceOwnerDevicesWithKey(deviceId, key, String(yield* nowMs)),
      );
      if (Result.isFailure(replaced)) return unsaved();
      for (const old of replaced.success) {
        held.protocol.revokeDevice(old);
        yield* PubSub.publish(state.revocations, old);
      }
      // The model only labels the device list; a failed write never blocks pairing.
      if (Option.isSome(pending.model)) {
        yield* Effect.ignore(devices.setOwnerDeviceModel(deviceId, pending.model.value));
      }
      // The owner made the decision before expiry, while holding the pairing lock.
      const confirmed = held.protocol.confirmEnrollment(deviceId, confirmedAtMs);
      if (Result.isFailure(confirmed)) return pairingErrorResponse(confirmed.failure);
      held.verifications.delete(deviceId);
      return Http.status(204);
  });

  // crates/wonderd/src/lib.rs list_pending_enrollments
  yield* router.add({
    method: "GET",
    path: "/api/v1/pairing/pending",
    handler: Effect.fn("pairing.listPendingEnrollments")(function* (context: Router.RouteContext) {
        const refused = localOnly(context);
        if (refused !== undefined) return refused;
        const now = yield* nowMs;
        return yield* pairing.use((held) => {
          held.pruneVerifications(now);
          // Never return the challenge, nonce, transcript digest or comparison MAC: the phone's
          // displayed text can be reconstructed from them.
          return Http.jsonValue(
            200,
            held.protocol.pendingEnrollments(now).map((pending) => ({
              deviceId: pending.deviceId,
              label: pending.label,
              kind: deviceKind(Option.getOrUndefined(pending.model)),
              offerId: pending.challenge.offerId,
              hostInstallationId: pending.challenge.hostInstallationId,
              expiresAtMs: pending.challenge.expiresAtMs,
            })),
          );
        });
      }),
  });

  /**
   * crates/wonderd/src/lib.rs confirm_enrollment. Confirmation, persistence and session issuance
   * stay serialized under the pairing lock.
   */
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/pending/{device_id}/confirm",
    handler: Effect.fn("pairing.confirmEnrollment")(function* (context: Router.RouteContext) {
        const refused = localOnly(context);
        if (refused !== undefined) return refused;
        const param = Router.pathParam(context, "device_id");
        if (Result.isFailure(param)) return param.failure;
        const deviceId = param.success;
        const body = Http.bytes(context.request);
        if (Result.isFailure(body)) return body.failure;
        return yield* pairing.withLock((held) =>
          Effect.gen(function* () {
            const confirmedAtMs = yield* nowMs;
            const found = held.protocol.pendingEnrollment(deviceId, confirmedAtMs);
            if (Result.isFailure(found)) return pairingErrorResponse(found.failure);
            const pending = found.success;
            // crates/wonderd/src/lib.rs pairing_request: no body, or `null`, is the default request.
            let code: string | undefined;
            if (body.success.length > 0) {
              const request = Decode.fromSlice(Decode.option(EnrollmentConfirmation), body.success);
              if (Result.isFailure(request)) return Http.status(400);
              code = request.success?.code;
            }
            if (code === undefined || code === "") {
              return Http.text(
                400,
                "approval requires --code <TEXT>: ask the person to read the verification text from their phone",
              );
            }
            const verification = held.verification(pending);
            if (!held.codeMatches(verification, code)) {
              verification.attempts += 1;
              if (verification.attempts >= MAX_VERIFICATION_ATTEMPTS) {
                // The last attempt: the offer is withdrawn and the phone's claim with it.
                held.protocol.cancelOffer(pending.challenge.offerId);
                held.verifications.delete(deviceId);
                return Http.jsonValue(403, {
                  error: PAIRING_CODE_WITHDRAWN,
                  detail: `the verification code did not match ${MAX_VERIFICATION_ATTEMPTS} times, so this request was withdrawn; run \`cupola pair\` again`,
                });
              }
              return Http.jsonValue(403, {
                error: PAIRING_CODE_MISMATCH,
                detail:
                  "verification text does not match; ask the person to read the text from their phone again, or use --deny",
              });
            }
            return yield* confirmPending(held, deviceId, pending, confirmedAtMs);
          }),
        );
      }),
  });

  // crates/wonderd/src/lib.rs reject_enrollment
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/pending/{device_id}/reject",
    handler: Effect.fn("pairing.rejectEnrollment")(function* (context: Router.RouteContext) {
        const refused = localOnly(context);
        if (refused !== undefined) return refused;
        const param = Router.pathParam(context, "device_id");
        if (Result.isFailure(param)) return param.failure;
        const deviceId = param.success;
        const now = yield* nowMs;
        const again = yield* nowMs;
        return yield* pairing.use((held) => {
          const found = held.protocol.pendingEnrollment(deviceId, now);
          if (Result.isFailure(found)) return pairingErrorResponse(found.failure);
          held.protocol.revokeDevice(deviceId);
          held.verifications.delete(deviceId);
          held.pruneVerifications(again);
          return Http.status(204);
        });
      }),
  });

  /**
   * crates/wonderd/src/lib.rs create_pairing_offer, pairing_offer_response. No body (or `null`)
   * for the main route; `{"route": "home"}` for a link on this computer's home network address;
   * `{"route": "loopback"}` for a browser on this computer: the main route's origin, or
   * `LOOPBACK_OFFER_ORIGIN` while there is none.
   */
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/offers",
    handler: Effect.fn("pairing.createPairingOffer")(function* (context: Router.RouteContext) {
        const refused = localOnly(context);
        if (refused !== undefined) return refused;
        const body = Http.bytes(context.request);
        if (Result.isFailure(body)) return body.failure;
        let route: "home" | "loopback" | undefined;
        if (body.success.length > 0) {
          if (Result.isSuccess(Decode.fromSlice(Protocol.LoopbackPairingOfferParams, body.success))) route = "loopback";
          else {
            const request = Decode.fromSlice(Decode.option(Protocol.PairingOfferParams), body.success);
            if (Result.isFailure(request)) return Http.text(400, request.failure.message);
            route = request.success?.route;
          }
        }
        // The phone pins this key at pairing and checks it on every route later.
        const hostKey = yield* Effect.result(loadHostKey(config.dataDir));
        if (Result.isFailure(hostKey)) {
          return Http.text(500, `This computer's key could not be read: ${hostKey.failure.message}`);
        }
        let publicOrigin: string | undefined;
        if (route === "home") {
          // The first home address that answers; the phone must be on that network.
          publicOrigin = (yield* homeRoutes.origins)[0];
          if (publicOrigin === undefined) {
            return Http.text(
              503,
              "Home network connections are not running on this computer. Turn on same Wi-Fi connections in Settings, under Connections, in Cupola.",
            );
          }
        } else {
          publicOrigin = yield* currentPublicOrigin;
          // A browser on this computer dials the host on loopback and checks only that the
          // challenge repeats the link's origin, so it pairs before any route has an address.
          if (route === "loopback") publicOrigin ??= LOOPBACK_OFFER_ORIGIN;
        }
        const origin = publicOrigin;
        const pin = hostKey.success.pin();
        const now = yield* nowMs;
        const again = yield* nowMs;
        return yield* pairing.use((held) => {
          held.pruneVerifications(now);
          if (origin === undefined) {
            return Http.text(
              503,
              "This computer's connection address isn't ready yet. Check `cupola status`.",
            );
          }
          const offer = held.protocol.createOfferWithHostKey(
            origin,
            state.hostInstallationId,
            Option.some(pin),
            again,
          );
          return Http.json(201, pairingOfferWire(offer), NO_STORE);
        });
      }),
  });

  // crates/wonderd/src/lib.rs cancel_pairing_offer
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/offers/{offer_id}/cancel",
    handler: Effect.fn("pairing.cancelPairingOffer")(function* (context: Router.RouteContext) {
        const refused = localOnly(context);
        if (refused !== undefined) return refused;
        const param = Router.pathParam(context, "offer_id");
        if (Result.isFailure(param)) return param.failure;
        const now = yield* nowMs;
        return yield* pairing.use((held) => {
          const removed = held.protocol.cancelOffer(param.success);
          held.pruneVerifications(now);
          return Http.status(removed ? 204 : 404);
        });
      }),
  });

  interface Claim {
    readonly label: string;
    readonly model: string | undefined;
    readonly sessionExpiration: string;
    readonly publicKey: DevicePublicKeyJwk;
  }

  /** The part `claim_pairing_offer` and `claim_pairing_code` share once the offer is named. */
  const claim = Effect.fn("pairing.claim")(function* (
    request: Claim,
    limited: boolean,
    claimWith: (
      held: HostPairingState,
      sessionExpiresAtMs: Option.Option<bigint>,
      now: bigint,
    ) => Result.Result<ClaimedDevice, PairingError>,
  ) {
      if (!validDeviceLabel(request.label)) return Http.status(400);
      if (limited) {
        const attemptAt = yield* nowMs;
        if (!(yield* pairing.use((held) => held.protocol.allowHumanCodeAttempt(attemptAt)))) {
          return Http.text(429, "too many pairing code attempts", [["retry-after", "60"]]);
        }
      }
      const deadline = sessionExpirationDeadline(request.sessionExpiration, yield* nowMs);
      if (Result.isFailure(deadline)) return pairingErrorResponse(deadline.failure);
      const now = yield* nowMs;
      return yield* pairing.use((held) => {
        const result = claimWith(held, deadline.success, now);
        if (Result.isFailure(result)) return pairingErrorResponse(result.failure);
        const model = deviceModel(request.model);
        if (model !== undefined) held.protocol.setPendingModel(result.success.deviceId, model);
        return Http.json(200, claimedDeviceWire(result.success), NO_STORE);
      });
  });

  // crates/wonderd/src/lib.rs claim_pairing_offer
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/claim",
    handler: Effect.fn("pairing.claimPairingOffer")(function* ({ request }: Router.RouteContext) {
        const body = Http.jsonBody(request, ClaimRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isFailure(body)) return body.failure;
        const claimRequest = body.success;
        return yield* claim(claimRequest, false, (held, sessionExpiresAtMs, now) =>
          held.protocol.claimOfferWithSessionExpiration(
            claimRequest.offerId,
            claimRequest.secret,
            claimRequest.publicKey,
            claimRequest.label,
            sessionExpiresAtMs,
            now,
          ),
        );
      }),
  });

  // crates/wonderd/src/lib.rs claim_pairing_code
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/code",
    handler: Effect.fn("pairing.claimPairingCode")(function* ({ request }: Router.RouteContext) {
        const body = Http.jsonBody(request, PairingCodeRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isFailure(body)) return body.failure;
        const codeRequest = body.success;
        return yield* claim(codeRequest, true, (held, sessionExpiresAtMs, now) =>
          held.protocol.claimOfferByHumanCode(
            codeRequest.humanCode,
            codeRequest.publicKey,
            codeRequest.label,
            sessionExpiresAtMs,
            now,
          ),
        );
      }),
  });

  /**
   * The claim of a browser on this computer, for its key, made by the host itself: a loopback offer
   * claimed at once with its own secret. Called with the pairing lock held.
   */
  const claimForBrowser = (
    held: HostPairingState,
    local: LocalRequest,
    pin: string,
    sessionExpiresAtMs: Option.Option<bigint>,
    now: bigint,
  ): Result.Result<ClaimedDevice, PairingError> => {
    held.pruneVerifications(now);
    const offer = held.protocol.createOfferWithHostKey(local.origin, state.hostInstallationId, Option.some(pin), now);
    const secret = new URLSearchParams(offer.url.slice(offer.url.indexOf("#") + 1)).get("secret") ?? "";
    const result = held.protocol.claimOfferWithSessionExpiration(
      offer.offerId,
      secret,
      local.publicKey,
      local.label,
      sessionExpiresAtMs,
      now,
    );
    const model = deviceModel(local.model);
    if (Result.isSuccess(result) && model !== undefined) held.protocol.setPendingModel(result.success.deviceId, model);
    return result;
  };

  const readPin = Effect.gen(function* () {
    const hostKey = yield* Effect.result(loadHostKey(config.dataDir));
    return Result.isFailure(hostKey)
      ? Result.fail(Http.text(500, `This computer's key could not be read: ${hostKey.failure.message}`))
      : Result.succeed(hostKey.success.pin());
  });

  /**
   * Cupola-only, no Rust counterpart: a browser on this computer connects without a pairing link.
   * Only Cupola's extension (the router's public pairing check: an allowed extension ID) and only on
   * loopback; anything else is 404. Two ways, the host's choice:
   *
   * - **The "Allow" alert** (localApproval.ts), when this host has a working approval program
   *   (Cupola.app on a Mac). It answers at once with the claim and the host key pin; the owner
   *   answers in the alert, and the browser asks for its session as after any claim (409 until
   *   allowed; refused once declined).
   * - **One command** (localCode.ts) everywhere else. It answers 202 with a short single-use code
   *   and the command `cupola allow <code>`; the owner runs it in a terminal here, which claims and
   *   confirms the browser's key (`/api/v1/pairing/local/allow`). The browser sends `{"check":
   *   true, "publicKey": …}` to the same route until it is allowed (200 with the claim), then signs
   *   the claim's challenge at `/api/v1/pairing/session`.
   */
  const approvalProgram = localApprovalProgram(process.env);
  const codes = new LocalCodes();
  let asking = false;
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/local",
    handler: Effect.fn("pairing.claimLocal")(function* ({ request, authority }: Router.RouteContext) {
        const origin = authority.matchedOrigin;
        if (origin === undefined || !Origins.isLoopbackRouteOrigin(origin)) return Http.status(404);
        const checked = Http.jsonBody(request, LocalCheckRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isSuccess(checked)) {
          if (!checked.success.check) return Http.status(400);
          const pin = yield* readPin;
          if (Result.isFailure(pin)) return pin.failure;
          const now = yield* nowMs;
          const answer = yield* pairing.use(() => codes.check(checked.success.publicKey, now));
          switch (answer.state) {
            case "waiting":
              return Http.json(202, { state: "waiting", expiresAtMs: answer.expiresAtMs }, NO_STORE);
            case "allowed":
              return Http.json(
                200,
                {
                  state: "allowed",
                  claim: claimedDeviceWire({ deviceId: answer.deviceId, challenge: answer.challenge }),
                  hostKey: pin.success,
                },
                NO_STORE,
              );
            case "ended":
              return Http.jsonValue(410, { state: "ended", reason: answer.reason }, NO_STORE);
          }
        }
        const body = Http.jsonBody(request, LocalClaimRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isFailure(body)) return body.failure;
        const local: LocalRequest = { ...body.success, origin };
        if (!validDeviceLabel(local.label)) return Http.status(400);
        const deadline = sessionExpirationDeadline(local.sessionExpiration, yield* nowMs);
        if (Result.isFailure(deadline)) return pairingErrorResponse(deadline.failure);
        const pin = yield* readPin;
        if (Result.isFailure(pin)) return pin.failure;
        const now = yield* nowMs;

        if (approvalProgram === undefined || !approvalProgramRuns(approvalProgram)) {
          return yield* pairing.use((held) => {
            held.pruneVerifications(now);
            const allowed = codes.allowedFor(jwkThumbprint(local.publicKey), now);
            if (allowed !== undefined) {
              // This page was reloaded after the owner allowed it: the same claim, no new code.
              return Http.json(
                200,
                {
                  approval: "command",
                  state: "allowed",
                  claim: claimedDeviceWire({ deviceId: allowed.deviceId, challenge: allowed.challenge }),
                  hostKey: pin.success,
                  fingerprint: allowed.fingerprint,
                },
                NO_STORE,
              );
            }
            const opened = codes.open(local, now);
            return Http.json(
              202,
              {
                approval: "command",
                state: "waiting",
                code: opened.code,
                command: allowCommand(opened.code),
                fingerprint: opened.fingerprint,
                expiresAtMs: opened.expiresAtMs,
                hostKey: pin.success,
              },
              NO_STORE,
            );
          });
        }

        if (asking) return Http.text(409, "Another browser is waiting for an answer on this computer.");
        const claimed = yield* pairing.use((held) => claimForBrowser(held, local, pin.success, deadline.success, now));
        if (Result.isFailure(claimed)) return pairingErrorResponse(claimed.failure);
        const { deviceId, challenge } = claimed.success;
        asking = true;
        const waitMs = Number(challenge.expiresAtMs - now);
        yield* Effect.forkDetach(
          askOwner(approvalProgram, deviceModel(local.model) ?? local.label, Math.max(0, waitMs)).pipe(
            Effect.flatMap((answer) =>
              pairing.withLock((held) =>
                Effect.gen(function* () {
                  const at = yield* nowMs;
                  const found = held.protocol.pendingEnrollment(deviceId, at);
                  if (Result.isFailure(found)) return;
                  if (answer === "allowed") yield* confirmPending(held, deviceId, found.success, at);
                  else {
                    held.protocol.revokeDevice(deviceId);
                    held.verifications.delete(deviceId);
                  }
                }),
              ),
            ),
            Effect.ensuring(Effect.sync(() => {
              asking = false;
            })),
          ),
        );
        return Http.json(
          200,
          { approval: "alert", claim: claimedDeviceWire(claimed.success), hostKey: pin.success },
          NO_STORE,
        );
      }),
  });

  /**
   * Cupola-only: `cupola allow <code>`, the owner approving the browser whose connect page shows
   * that code (localCode.ts). Only with the loopback capability: no web page, extension or paired
   * device can reach it. Claims the browser's key and confirms it in one step; the browser's next
   * check gets the claim. Answers who was allowed, so the terminal can name it.
   */
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/local/allow",
    handler: Effect.fn("pairing.allowLocal")(function* (context: Router.RouteContext) {
        if (!context.authority.localOwner) {
          return Http.text(403, "Allow a browser from a terminal on this computer: cupola allow <code>.");
        }
        const body = Http.jsonBody(context.request, LocalAllowRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isFailure(body)) return body.failure;
        const pin = yield* readPin;
        if (Result.isFailure(pin)) return pin.failure;
        return yield* pairing.withLock((held) =>
          Effect.gen(function* () {
            const now = yield* nowMs;
            const answer = codes.allow(body.success.code, now);
            if (!answer.ok) {
              switch (answer.refusal) {
                case "mismatch":
                  return Http.jsonValue(403, { error: "local_code_mismatch", triesLeft: answer.triesLeft });
                case "malformed":
                  return Http.jsonValue(400, { error: "local_code_malformed" });
                case "none":
                  return Http.jsonValue(404, { error: "no_local_request" });
                default:
                  return Http.jsonValue(410, { error: `local_code_${answer.refusal}` });
              }
            }
            const entry = answer.entry;
            const deadline = sessionExpirationDeadline(entry.request.sessionExpiration, now);
            if (Result.isFailure(deadline)) return pairingErrorResponse(deadline.failure);
            const claimed = claimForBrowser(held, entry.request, pin.success, deadline.success, now);
            if (Result.isFailure(claimed)) return pairingErrorResponse(claimed.failure);
            const { deviceId, challenge } = claimed.success;
            const found = held.protocol.pendingEnrollment(deviceId, now);
            if (Result.isFailure(found)) return pairingErrorResponse(found.failure);
            const confirmed = yield* confirmPending(held, deviceId, found.success, now);
            if (confirmed.status !== 204) return confirmed;
            codes.allowed(entry, deviceId, challenge);
            return Http.jsonValue(200, {
              deviceId,
              label: entry.request.label,
              model: deviceModel(entry.request.model) ?? null,
              fingerprint: entry.fingerprint,
            });
          }),
        );
      }),
  });

  // crates/wonderd/src/lib.rs create_session_refresh_challenge
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/session/refresh-challenge",
    handler: Effect.fn("pairing.createSessionRefreshChallenge")(function* ({ request, authority }: Router.RouteContext) {
        const origin = authority.matchedOrigin;
        if (origin === undefined) return Http.missingExtension("wonderd::MatchedOrigin");
        const body = Http.jsonBody(request, SessionRefreshChallengeRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isFailure(body)) return body.failure;
        const deviceId = body.success.deviceId;
        const now = yield* nowMs;
        const issued = yield* pairing.use((held) =>
          held.protocol.issueFreshChallenge(deviceId, origin, state.hostInstallationId, now),
        );
        if (Result.isSuccess(issued)) return Http.json(200, challengeWire(issued.success), NO_STORE);
        const reason = pairingRefusalReason(issued.failure.reason);
        if (reason !== undefined) {
          logDeviceAuthRefusal("session refresh", `device ${idPrefix(deviceId)}`, reason, Number(yield* nowMs));
        }
        return pairingErrorResponse(issued.failure);
      }),
  });

  // crates/wonderd/src/lib.rs create_session
  yield* router.add({
    method: "POST",
    path: "/api/v1/pairing/session",
    handler: Effect.fn("pairing.createSession")(function* ({ request }: Router.RouteContext) {
        const body = Http.jsonBody(request, SessionRequest, MAX_PUBLIC_PAIRING_BODY_BYTES);
        if (Result.isFailure(body)) return body.failure;
        const { challengeId, signature } = body.success;
        return yield* pairing.withLock((held) =>
          Effect.gen(function* () {
            const verified = held.protocol.verifyChallenge(challengeId, signature, yield* nowMs);
            if (Result.isFailure(verified)) {
              const reason = pairingRefusalReason(verified.failure.reason);
              if (reason !== undefined) {
                logDeviceAuthRefusal(
                  "session sign-in",
                  `challenge ${idPrefix(challengeId)}`,
                  reason,
                  Number(yield* nowMs),
                );
              }
              return pairingErrorResponse(verified.failure);
            }
            const session = verified.success;
            const stored = yield* Effect.result(
              devices.insertSession(
                sessionTokenHash(session.sessionToken),
                session.deviceId,
                csrfTokenHash(session.csrfToken),
                Number(session.expiresAtMs),
                String(yield* nowMs),
              ),
            );
            if (Result.isFailure(stored)) {
              held.protocol.rollbackSession(challengeId, session);
              return Http.text(500, "session persistence failed");
            }
            const never = session.expiresAtMs === NEVER_EXPIRES_AT_MS;
            const now = yield* nowMs;
            const maxAge = never
              ? 2147483647n
              : (session.expiresAtMs > now ? session.expiresAtMs - now : 0n) / 1000n;
            const cookie = `__Host-wonder_session=${session.sessionToken}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;
            return Http.json(
              200,
              {
                sessionToken: session.sessionToken,
                deviceId: session.deviceId,
                csrfToken: session.csrfToken,
                hostInstallationId: session.hostInstallationId,
                expiresAtMs: never ? null : session.expiresAtMs,
              },
              [["set-cookie", cookie], ...NO_STORE],
            );
          }),
        );
      }),
  });

  // crates/wonderd/src/lib.rs pairing_link_opened_in_browser: a pairing link opened outside the app lands here.
  yield* router.add({
    method: "GET",
    path: "/pair",
    handler: () =>
      Effect.succeed(
        Http.text(
          200,
          "This is a Cupola pairing link. Open Cupola on your iPhone or iPad, tap Add computer, and scan or paste it there.\n",
        ),
      ),
  });
});

export const layer = Layer.effectDiscard(routes);
