/**
 * Cupola's `devices` module: the paired-device list: list, rename, revoke (owner or the device
 * itself, signed), forget.
 *
 * Ported from crates/wonderd/src/lib.rs: `list_devices`, `rename_device`, `revoke_device`,
 * `forget_device` and what they share (`valid_device_label`, `DeviceSummary`, `device_kind`). The
 * signed action check (`verify_signed_action`, `action_body_sha256`) is the relay module's
 * (`@cupola/module-relay/signedAction`), the host's one copy. The RPC methods (`devices.*`) reach
 * these routes through rpc-core's method table.
 */
import {
  actionBodySha256,
  makeVerifySignedAction,
  SignedActionFields,
  signedActionFields,
} from "@cupola/module-relay/signedAction";
import { Decode, Http, Protocol, Refusals, Router, Serde, State } from "@cupola/module-rpc-core";
import { nowMs, Pairing } from "@cupola/module-rpc-core/pairingState";
import { Devices } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** crates/wonderd/src/lib.rs DeviceKind */
export type DeviceKind = "phone" | "tablet" | "browser";

const BROWSERS = ["chrome", "chromium", "edge", "firefox", "safari", "brave", "opera"];
const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/**
 * crates/wonderd/src/lib.rs device_kind. What a paired device is, from the model its claim sent:
 * `iPad…` is a tablet, a browser's name is a browser, anything else (no model too) is a phone.
 */
export function deviceKind(model: string | undefined): DeviceKind {
  if (model === undefined) return "phone";
  const trimmed = Protocol.rustTrim(model);
  if (trimmed.startsWith("iPad")) return "tablet";
  return BROWSERS.includes(asciiLower(trimmed)) ? "browser" : "phone";
}

/** crates/wonderd/src/lib.rs DeviceSummary::owner, as `Json` writes it (the struct's order). */
export function deviceSummary(device: Devices.StoredDevice): Serde.Writable {
  const model = Option.getOrUndefined(device.model);
  return {
    id: device.id,
    createdAt: device.createdAt,
    label: device.label,
    role: "owner",
    lastSeenAt: Option.getOrNull(device.lastSeenAt),
    revokedAt: Option.getOrNull(device.revokedAt),
    sessionExpiresAtMs: Option.getOrNull(device.sessionExpiresAtMs),
    model: model ?? null,
    kind: deviceKind(model),
  };
}

/** Rust `char::is_control`: the Unicode category Cc. */
const hasControl = (text: string): boolean => /\p{Cc}/u.test(text);

/** crates/wonderd/src/lib.rs valid_device_label */
export function validDeviceLabel(label: string): boolean {
  const trimmed = Protocol.rustTrim(label);
  return trimmed !== "" && [...trimmed].length <= 160 && !hasControl(trimmed);
}

/** `Json<Option<SignedActionFields>>`, the body of revoke_device (relay's `SignedActionFields`). */
const RevokeBody = Decode.option(SignedActionFields);

/** crates/wonderd/src/lib.rs RenameDeviceRequest */
export interface RenameDeviceRequest {
  readonly label: string;
  readonly action: SignedActionFields;
}

/** `RenameDeviceRequest` on the wire: `label`, with the signed action's fields beside it. */
const RenameDeviceRequestDe: Decode.De<RenameDeviceRequest> = Decode.map(
  Schema.Struct({ label: Schema.String, ...signedActionFields }),
  ({ label, ...action }) => ({ label, action }),
);

/** The body of a device's approve (`pairing.confirm`) and allow (`pairing.allow`): the code and the signed fields. */
const CodeBody = Schema.Struct({ code: Schema.String, ...signedActionFields });

const routes = Effect.gen(function* () {
  const router = yield* Router.HostRouter;
  const store = yield* Devices.DeviceStore;
  const pairing = yield* Pairing;
  const state = yield* State.HostState;
  const verifySignedAction = yield* makeVerifySignedAction;
  const config = yield* State.HostConfig;

  /** `Extension<OwnerAuthority>`: every authenticated request has it; a request without it is axum's 500. */
  const ownerRequired = (authority: Http.Authority): Http.HostResponse | undefined =>
    authority.owner ? undefined : Http.missingExtension("wonderd::OwnerAuthority");

  // crates/wonderd/src/lib.rs list_devices
  yield* router.add({
    method: "GET",
    path: "/api/v1/devices",
    handler: ({ authority }) => {
      const refused = ownerRequired(authority);
      if (refused !== undefined) return Effect.succeed(refused);
      return Effect.match(store.listOwnerDevices, {
        onSuccess: (devices) => Http.json(200, devices.map(deviceSummary)),
        onFailure: () => Http.text(500, "device listing failed"),
      });
    },
  });

  // crates/wonderd/src/lib.rs rename_device
  yield* router.add({
    method: "PATCH",
    path: "/api/v1/devices/{device_id}",
    handler: Effect.fn("devices.renameDevice")(function* (context: Router.RouteContext) {
      const { authority, request } = context;
      const refused = ownerRequired(authority);
      if (refused !== undefined) return refused;
      const param = Router.pathParam(context, "device_id");
      if (Result.isFailure(param)) return param.failure;
      const deviceId = param.success;
      const body = Http.jsonBody(request, RenameDeviceRequestDe);
      if (Result.isFailure(body)) return body.failure;
      if (authority.device === undefined && !authority.localOwner) {
        return Http.text(401, "paired device required");
      }
      const label = Protocol.rustTrim(body.success.label);
      if (!validDeviceLabel(label)) {
        return Http.text(400, "device label must be 1-160 characters and contain no control characters");
      }
      if (authority.device !== undefined) {
        const verified = yield* verifySignedAction(
          authority.device,
          "device.rename",
          `/api/v1/devices/${deviceId}`,
          actionBodySha256([label]),
          body.success.action,
          "active",
        );
        if (Result.isFailure(verified)) return Http.text(401, verified.failure);
      }
      const renamed = yield* Effect.result(store.renameOwnerDevice(deviceId, label));
      if (Result.isFailure(renamed)) return Http.text(500, "device rename failed");
      if (!renamed.success) return Http.status(404);
      const listed = yield* Effect.result(store.listOwnerDevices);
      if (Result.isFailure(listed)) return Http.text(500, "device listing failed");
      const device = listed.success.find((stored) => stored.id === deviceId);
      return device === undefined ? Http.status(404) : Http.json(200, deviceSummary(device));
    }),
  });

  // crates/wonderd/src/lib.rs forget_device
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/{device_id}/forget",
    handler: Effect.fn("devices.forgetDevice")(function* (context: Router.RouteContext) {
      const param = Router.pathParam(context, "device_id");
      if (Result.isFailure(param)) return param.failure;
      if (!context.authority.localOwner) return Http.text(403, "local owner required");
      const deviceId = param.success;
      const forgotten = yield* Effect.result(store.forgetRevokedDevice(deviceId));
      if (Result.isFailure(forgotten)) return Http.text(500, "device history could not be removed");
      if (!forgotten.success) return Http.text(404, "revoked device not found");
      yield* pairing.use((held) => held.protocol.forgetDevice(deviceId));
      return Http.status(204);
    }),
  });

  // crates/wonderd/src/lib.rs revoke_device
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/{device_id}/revoke",
    handler: Effect.fn("devices.revokeDevice")(function* (context: Router.RouteContext) {
      const { authority, request } = context;
      const refused = ownerRequired(authority);
      if (refused !== undefined) return refused;
      const param = Router.pathParam(context, "device_id");
      if (Result.isFailure(param)) return param.failure;
      const deviceId = param.success;
      const body = Http.jsonBody(request, RevokeBody);
      if (Result.isFailure(body)) return body.failure;
      if (authority.device === undefined && !authority.localOwner) {
        return Http.text(401, "paired device required");
      }
      const device = authority.device;
      if (device !== undefined) {
        const fields = body.success;
        if (fields === undefined) return Http.text(401, "signed action fields are required");
        const target = `/api/v1/devices/${deviceId}/revoke`;
        const verified = yield* verifySignedAction(device, "device.revoke", target, actionBodySha256([]), fields, "active");
        if (Result.isFailure(verified)) return Http.text(401, verified.failure);
        // A paired device may disconnect only itself; disconnecting another device is the
        // owner's call on this computer.
        if (!authority.localOwner && device.deviceId !== deviceId) {
          Refusals.logDeviceAuthRefusal(
            "device revoke",
            `device ${Refusals.idPrefix(device.deviceId)}`,
            `tried to revoke another device ${Refusals.idPrefix(deviceId)}`,
            Number(yield* nowMs),
          );
          return Http.text(
            403,
            "a paired device can disconnect only itself; disconnect other devices on your computer",
          );
        }
      }
      return yield* pairing.withLock((held) =>
        Effect.gen(function* () {
          const revoked = yield* Effect.result(store.revokeOwnerDevice(deviceId, String(yield* nowMs)));
          if (Result.isFailure(revoked)) return Http.text(500, "device revocation failed");
          if (!revoked.success) return Http.status(404);
          held.protocol.revokeDevice(deviceId);
          // Every live connection of the device ends (rpc-core's server listens for this).
          yield* PubSub.publish(state.revocations, deviceId);
          return Http.status(204);
        }),
      );
    }),
  });

  // ---------------------------------------------------------------------------------------------
  // Cupola-only: what `cupola pair`, `cupola pair --approve|--deny|--cancel`, `cupola allow CODE`
  // and the owner's revoke do, for a paired device (Cupola for Chrome's Settings → Connections →
  // Phones and browsers). Each route checks the device, then sends the request to the pairing or
  // revoke route above as the owner at the computer does, so the CLI and the device run the same
  // host code. A request without a paired device's session never reaches a handler (the router
  // answers 401); a step that lets a device in or takes one out (approve, allow, remove) is also
  // signed with the device's key, like rename and revoke.

  /** One request to this host's own routes with the loopback capability, as the CLI sends it. */
  const asOwner = (method: string, path: string, body?: Serde.Writable): Effect.Effect<Http.HostResponse> =>
    router.handle({
      method,
      path,
      query: undefined,
      headers: {
        "content-type": "application/json",
        "x-wonder-loopback-capability": config.loopbackCapability,
      },
      body: body === undefined ? new Uint8Array() : new TextEncoder().encode(Serde.toStringOrdered(body)),
    });

  /**
   * One log line per step a paired device took here: what, which device asked (an id prefix), on
   * which device or offer, and the answer. Never a code or a link: the link carries the offer's secret.
   */
  const audited = (
    action: string,
    authority: Http.Authority,
    subject: string | undefined,
    response: Effect.Effect<Http.HostResponse>,
  ): Effect.Effect<Http.HostResponse> =>
    Effect.tap(response, (answer) =>
      Effect.logInfo(`device_${action}`).pipe(
        Effect.annotateLogs({
          by: authority.device === undefined ? "owner" : Refusals.idPrefix(authority.device.deviceId),
          ...(subject === undefined ? {} : { subject: Refusals.idPrefix(subject) }),
          status: answer.status,
        }),
      ),
    );

  /** The paired device asking, or why it may not: these routes are for paired devices only. */
  const pairedDevice = (authority: Http.Authority): Result.Result<Http.AuthenticatedDevice, Http.HostResponse> =>
    authority.device !== undefined && authority.owner
      ? Result.succeed(authority.device)
      : Result.fail(Http.text(401, "paired device required"));

  /** Checks a step that lets a device in or takes one out, signed by the paired device asking. */
  const signedBy = Effect.fn("devices.signedBy")(function* (
    authority: Http.Authority,
    action: string,
    target: string,
    body: ReadonlyArray<string>,
    fields: SignedActionFields | undefined,
  ) {
    const device = pairedDevice(authority);
    if (Result.isFailure(device)) return device.failure;
    if (fields === undefined) return Http.text(401, "signed action fields are required");
    const verified = yield* verifySignedAction(device.success, action, target, actionBodySha256(body), fields, "active");
    return Result.isFailure(verified) ? Http.text(401, verified.failure) : undefined;
  });

  const readJson = (response: Http.HostResponse): unknown => {
    try {
      return JSON.parse(new TextDecoder().decode(response.body));
    } catch {
      return undefined;
    }
  };

  /**
   * `cupola pair` with no `--route` (cli/src/pair.ts `pairingOffer`, `{ kind: "any" }`): the main
   * route's link, or, while it has no address, one on this computer's home network. `network`
   * says which, so the page can say the phone must be on the same Wi-Fi.
   */
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/pairing/offers",
    handler: Effect.fn("devices.pairingOffer")(function* ({ authority }: Router.RouteContext) {
      const device = pairedDevice(authority);
      if (Result.isFailure(device)) return device.failure;
      let network: "main" | "home" = "main";
      let offer = yield* audited("pairing_offer", authority, undefined, asOwner("POST", "/api/v1/pairing/offers"));
      if (offer.status === 503) {
        network = "home";
        const home = yield* audited("pairing_offer_home", authority, undefined, asOwner("POST", "/api/v1/pairing/offers", { route: "home" }));
        if (home.status === 503) {
          return Http.text(
            503,
            "No address your phone can reach is ready on this computer yet. Turn on same Wi-Fi connections or Tailscale, then try again.",
          );
        }
        offer = home;
      }
      const body = readJson(offer);
      if (offer.status !== 201 || typeof body !== "object" || body === null) return offer;
      return Http.json(201, { ...(body as Record<string, Serde.Writable>), network }, [["cache-control", "no-store"]]);
    }),
  });

  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/pairing/offers/{offer_id}/cancel",
    handler: Effect.fn("devices.pairingCancel")(function* (context: Router.RouteContext) {
      const device = pairedDevice(context.authority);
      if (Result.isFailure(device)) return device.failure;
      const param = Router.pathParam(context, "offer_id");
      if (Result.isFailure(param)) return param.failure;
      return yield* audited(
        "pairing_cancel",
        context.authority,
        param.success,
        asOwner("POST", `/api/v1/pairing/offers/${encodeURIComponent(param.success)}/cancel`),
      );
    }),
  });

  yield* router.add({
    method: "GET",
    path: "/api/v1/devices/pairing/pending",
    handler: Effect.fn("devices.pairingPending")(function* ({ authority }: Router.RouteContext) {
      const device = pairedDevice(authority);
      if (Result.isFailure(device)) return device.failure;
      return yield* asOwner("GET", "/api/v1/pairing/pending");
    }),
  });

  /** `cupola pair --approve ID --code CODE`: signed `pairing.confirm` over `[code]`. */
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/pairing/pending/{device_id}/confirm",
    handler: Effect.fn("devices.pairingConfirm")(function* (context: Router.RouteContext) {
      const param = Router.pathParam(context, "device_id");
      if (Result.isFailure(param)) return param.failure;
      const body = Http.jsonBody(context.request, CodeBody);
      if (Result.isFailure(body)) return body.failure;
      const { code, ...fields } = body.success;
      const target = `/api/v1/devices/pairing/pending/${param.success}/confirm`;
      const refused = yield* signedBy(context.authority, "pairing.confirm", target, [code], fields);
      if (refused !== undefined) return refused;
      return yield* audited(
        "pairing_approve",
        context.authority,
        param.success,
        asOwner("POST", `/api/v1/pairing/pending/${encodeURIComponent(param.success)}/confirm`, { code }),
      );
    }),
  });

  /** `cupola pair --deny ID`. */
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/pairing/pending/{device_id}/reject",
    handler: Effect.fn("devices.pairingReject")(function* (context: Router.RouteContext) {
      const device = pairedDevice(context.authority);
      if (Result.isFailure(device)) return device.failure;
      const param = Router.pathParam(context, "device_id");
      if (Result.isFailure(param)) return param.failure;
      return yield* audited(
        "pairing_decline",
        context.authority,
        param.success,
        asOwner("POST", `/api/v1/pairing/pending/${encodeURIComponent(param.success)}/reject`),
      );
    }),
  });

  /** `cupola allow CODE`: signed `pairing.allow` over `[code]`. */
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/pairing/allow",
    handler: Effect.fn("devices.pairingAllow")(function* (context: Router.RouteContext) {
      const body = Http.jsonBody(context.request, CodeBody);
      if (Result.isFailure(body)) return body.failure;
      const { code, ...fields } = body.success;
      const refused = yield* signedBy(context.authority, "pairing.allow", "/api/v1/devices/pairing/allow", [code], fields);
      if (refused !== undefined) return refused;
      return yield* audited("pairing_allow", context.authority, undefined, asOwner("POST", "/api/v1/pairing/local/allow", { code }));
    }),
  });

  /**
   * The owner's revoke of any paired device (`POST /api/v1/devices/{id}/revoke` with the loopback
   * capability), for a paired device: signed `device.remove` over `[]`. The revoke route itself
   * still lets a paired device disconnect only itself.
   */
  yield* router.add({
    method: "POST",
    path: "/api/v1/devices/{device_id}/remove",
    handler: Effect.fn("devices.removeDevice")(function* (context: Router.RouteContext) {
      const param = Router.pathParam(context, "device_id");
      if (Result.isFailure(param)) return param.failure;
      const body = Http.jsonBody(context.request, RevokeBody);
      if (Result.isFailure(body)) return body.failure;
      const target = `/api/v1/devices/${param.success}/remove`;
      const refused = yield* signedBy(context.authority, "device.remove", target, [], body.success);
      if (refused !== undefined) return refused;
      return yield* audited(
        "remove",
        context.authority,
        param.success,
        asOwner("POST", `/api/v1/devices/${encodeURIComponent(param.success)}/revoke`, null),
      );
    }),
  });
});

export const layer = Layer.effectDiscard(routes);
