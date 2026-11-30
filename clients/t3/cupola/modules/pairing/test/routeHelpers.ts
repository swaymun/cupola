// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 for the text a phone shows, and the status log file.
/**
 * What the Rust route tests of pairing share (crates/wonderd/src/enrollment_tests.rs): the fixture
 * host, `call`, `send`, `sign_challenge`, `phone_code` and `pair_phone`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as RpcCore from "@cupola/module-rpc-core";
import {
  makeTestHost,
  type TestAnswer,
  type TestHost,
  type TestHostOptions,
} from "@cupola/module-rpc-core/testing";
import { Devices } from "@cupola/store";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layer as devicesLayer } from "../../devices/src/index.ts";
import { layer as pairingLayer } from "../src/index.ts";
import { type Challenge } from "@cupola/api/protocol";
import { challengeTranscriptToBytes } from "@cupola/api/transcript";
import { challengeTranscript, publicJwk, sign, signChallenge, type SigningKey } from "../../../api/test/helpers.ts";
import { canonicalActionTranscript } from "@cupola/api/transcript";
import { actionBodySha256 } from "../../relay/src/signedAction.ts";
import { nowMs } from "@cupola/module-rpc-core/pairingState";

/** `value["a"]["b"]` of serde_json: undefined where the path does not lead. */
export function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as { readonly [key: string]: unknown })[String(key)];
  }
  return current;
}

export const text = (value: unknown): string =>
  typeof value === "string" ? value : assert.fail(`expected a string, got ${JSON.stringify(value)}`);

/** crates/wonderd/src/ingestion.rs tests::fixture, as far as pairing reads it. */
export const fixture = (options: TestHostOptions = {}): Promise<TestHost> =>
  makeTestHost({ modules: [RpcCore.layer, pairingLayer, devicesLayer], ...options });

/** The tunnel's status log in its own folder, as the Rust tests write `origin-status.jsonl`. */
export function statusLog(line: string): { readonly path: string; readonly remove: () => void } {
  const folder = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-origin-"));
  const path = NodePath.join(folder, "origin-status.jsonl");
  NodeFs.writeFileSync(path, line);
  return { path, remove: () => NodeFs.rmSync(folder, { recursive: true, force: true }) };
}

export const local = (host: TestHost): Readonly<Record<string, string>> => ({
  "x-wonder-loopback-capability": host.config.loopbackCapability,
});

/**
 * crates/wonderd/src/enrollment_tests.rs call: a POST from the public origin whose body is the
 * JSON text of `body` (`null` included), as the owner when `asOwner`.
 */
export const call = (host: TestHost, path: string, body: unknown, asOwner: boolean): Promise<TestAnswer> =>
  host.request({
    method: "POST",
    path,
    headers: {
      "content-type": "application/json",
      origin: host.config.publicOrigin,
      ...(asOwner ? local(host) : {}),
    },
    body: JSON.stringify(body),
  });

/** crates/wonderd/src/enrollment_tests.rs send: `null` is no body at all. */
export const send = (
  host: TestHost,
  method: string,
  path: string,
  headers: Readonly<Record<string, string>>,
  body: unknown,
): Promise<TestAnswer> =>
  host.request({
    method,
    path,
    headers: { "content-type": "application/json", ...headers },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });

/** `serde_json::from_value::<Challenge>` */
export function challengeOf(value: unknown): Challenge {
  const field = (name: string): string => text(at(value, name));
  return {
    challengeId: field("challengeId"),
    deviceId: field("deviceId"),
    nonce: field("nonce"),
    origin: field("origin"),
    hostInstallationId: field("hostInstallationId"),
    offerId: field("offerId"),
    issuedAtMs: BigInt(Number(at(value, "issuedAtMs"))),
    expiresAtMs: BigInt(Number(at(value, "expiresAtMs"))),
  };
}

export const key = (seed: number): SigningKey => ({ scalar: new Uint8Array(32).fill(seed) });

/** The claim body of a phone holding `signingKey`. */
export const claimBody = (
  humanCode: unknown,
  signingKey: SigningKey,
  label: string,
  model?: string,
): { readonly [key: string]: unknown } => ({
  humanCode,
  publicKey: publicJwk(signingKey.scalar),
  label,
  sessionExpiration: "never",
  ...(model === undefined ? {} : { model }),
});

/** crates/wonderd/src/enrollment_tests.rs sign_challenge */
export function signedChallenge(
  signingKey: SigningKey,
  deviceId: string,
  challenge: unknown,
): { readonly challengeId: string; readonly signature: string } {
  const parsed = { ...challengeOf(challenge), deviceId };
  return { challengeId: parsed.challengeId, signature: signChallenge(signingKey, parsed) };
}

/**
 * crates/wonderd/src/enrollment_tests.rs phone_code: the six digits the phone shows, computed as the
 * phone does (SHA-256 of the transcript, first 4 bytes big-endian, mod 10^6, zero-padded).
 */
export function phoneCode(challenge: unknown): string {
  const bytes = challengeTranscriptToBytes(challengeTranscript(challengeOf(challenge)));
  const value = NodeCrypto.createHash("sha256").update(bytes).digest().readUInt32BE(0) % 1_000_000;
  return value.toString().padStart(6, "0");
}

export interface PairedPhone {
  readonly id: string;
  readonly key: SigningKey;
  readonly cookie: string;
  readonly csrf: string;
}

/** crates/wonderd/src/enrollment_tests.rs pair_phone_reporting */
export async function pairPhone(host: TestHost, seed: number, label: string, model?: string): Promise<PairedPhone> {
  const origin = host.config.publicOrigin;
  const signingKey = key(seed);
  const offer = await send(host, "POST", "/api/v1/pairing/offers", local(host), null);
  assert.strictEqual(offer.status, 201);
  const claim = await send(
    host,
    "POST",
    "/api/v1/pairing/code",
    { origin },
    claimBody(at(offer.json, "humanCode"), signingKey, label, model),
  );
  assert.strictEqual(claim.status, 200);
  const id = text(at(claim.json, "deviceId"));
  const challenge = at(claim.json, "challenge");
  const confirmed = await send(host, "POST", `/api/v1/pairing/pending/${id}/confirm`, local(host), {
    code: phoneCode(challenge),
  });
  assert.strictEqual(confirmed.status, 204);
  const session = await send(
    host,
    "POST",
    "/api/v1/pairing/session",
    { origin },
    signedChallenge(signingKey, id, challenge),
  );
  assert.strictEqual(session.status, 200);
  return {
    id,
    key: signingKey,
    cookie: `__Host-wonder_session=${text(at(session.json, "sessionToken"))}`,
    csrf: text(at(session.json, "csrfToken")),
  };
}

export const storedDevices = (host: TestHost): Promise<ReadonlyArray<Devices.StoredDevice>> =>
  host.run(
    Effect.gen(function* () {
      const devices = yield* Devices.DeviceStore;
      return yield* Effect.orDie(devices.listOwnerDevices);
    }),
  );

/** The signed fields a paired device adds to a device action: its key over the `wonder-action-v1` transcript. */
export async function signedFields(
  host: TestHost,
  device: PairedPhone,
  action: string,
  target: string,
  body: ReadonlyArray<string>,
  nonce: string,
): Promise<{ readonly actionNonce: string; readonly issuedAtMs: number; readonly signature: string }> {
  const issuedAtMs = await host.run(nowMs);
  const signature = sign(
    device.key.scalar,
    canonicalActionTranscript({
      action,
      target,
      bodySha256: actionBodySha256(body),
      actionNonce: nonce,
      sessionBinding: device.csrf,
      deviceId: device.id,
      hostInstallationId: host.state.hostInstallationId,
      issuedAtMs,
      expectedState: "active",
    }),
  );
  return { actionNonce: nonce, issuedAtMs: Number(issuedAtMs), signature };
}

/** As a paired device, from the public origin, with its session cookie and CSRF token. */
export const asDevice = (host: TestHost, device: PairedPhone): Readonly<Record<string, string>> => ({
  origin: host.config.publicOrigin,
  cookie: device.cookie,
  "x-wonder-csrf": device.csrf,
});
