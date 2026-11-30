// Pairing links, the human code and the request bodies of a pairing, as the
// phone builds them (apps/native/Sources/WonderPairing/Protocol.swift,
// apps/ios/Wonder/ConnectionModel.swift) for the host's
// crates/wonder-api/src/pairing_protocol.rs.

import { fromBase64Url, toBase64Url } from "./encoding.ts";
import type { DeviceIdentity, DevicePublicKeyJwk } from "./identity.ts";
import { sessionTranscript, type Challenge } from "./transcripts.ts";

export class PairingLinkError extends Error {
  override name = "PairingLinkError";
  constructor() {
    super("Use the complete address or pairing QR code shown on your computer.");
  }
}

export class ChallengeError extends Error {
  override name = "ChallengeError";
  constructor(readonly reason: "wrongHost" | "expired") {
    super(reason === "expired"
      ? "This pairing request expired. Run cupola pair on your computer for a new code."
      : "This connection does not match your computer. Create a new pairing code on the intended computer.");
  }
}

/** `{origin}/pair#secret=…&offerId=…&hostInstallationId=…[&hostKey=…]`, parsed and checked. */
export interface PairingLink {
  origin: string;
  offerId: string;
  secret: string;
  hostInstallationId: string;
  /** The host key pin, when the link carries one (base64url SHA-256 of its SPKI). */
  hostKey: string | null;
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * An `https://host[:port]` origin with no path, query, fragment or sign-in.
 * Host names are lower-cased and a default `:443` dropped, as browsers name origins.
 */
export function parseOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new PairingLinkError();
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash ||
      !(url.pathname === "/" || url.pathname === "")) throw new PairingLinkError();
  // `new URL` turns "https://h/?" into an empty search; refuse the raw markers too.
  if (/[?#]/.test(input.trim().replace(/^https:\/\/[^/?#]*/i, ""))) throw new PairingLinkError();
  return url.origin;
}

/** A typed computer address: a bare name or IP gets `https://`; any other scheme is refused. */
export function parseAddress(input: string): string {
  const trimmed = input.trim();
  return parseOrigin(trimmed.includes("://") ? trimmed : "https://" + trimmed);
}

/** Parses a pairing link the way the phone does; throws {@link PairingLinkError}. */
export function parsePairingLink(input: string): PairingLink {
  const text = input.trim();
  const hashAt = text.indexOf("#");
  if (hashAt < 0) throw new PairingLinkError();
  const base = text.slice(0, hashAt), fragment = text.slice(hashAt + 1);
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new PairingLinkError();
  }
  if (url.pathname !== "/pair" || base.includes("?") || url.username || url.password) throw new PairingLinkError();
  const fields = new Map<string, string>();
  for (const part of fragment.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) throw new PairingLinkError();
    let name: string, value: string;
    try {
      name = decodeURIComponent(part.slice(0, eq));
      value = decodeURIComponent(part.slice(eq + 1));
    } catch {
      throw new PairingLinkError();
    }
    if (fields.has(name)) throw new PairingLinkError();
    fields.set(name, value);
  }
  const names = [...fields.keys()].sort().join(",");
  if (names !== "hostInstallationId,offerId,secret" && names !== "hostInstallationId,hostKey,offerId,secret") {
    throw new PairingLinkError();
  }
  const secret = fields.get("secret")!, offerId = fields.get("offerId")!, hostInstallationId = fields.get("hostInstallationId")!;
  if (!secret || !UUID.test(offerId) || !hostInstallationId) throw new PairingLinkError();
  let hostKey: string | null = null;
  if (fields.has("hostKey")) {
    hostKey = fields.get("hostKey")!;
    if (!isPin(hostKey)) throw new PairingLinkError();
  }
  return { origin: parseOrigin(`${url.protocol}//${url.host}`), offerId, secret, hostInstallationId, hostKey };
}

/** A canonical 43-character base64url SHA-256: the only shape a host key pin takes. */
export function isPin(value: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  try {
    const bytes = fromBase64Url(value);
    return bytes.length === 32 && toBase64Url(bytes) === value;
  } catch {
    return false;
  }
}

/**
 * The code a person types instead of scanning: the first 10 characters of the
 * link's secret. The host compares it upper-cased, so case does not matter.
 */
export function humanCode(secret: string): string {
  return secret.slice(0, 10).toUpperCase();
}

/** How long the session lasts before the device signs a new challenge; the phone sends `never`. */
export type SessionExpiration = "1h" | "1d" | "7d" | "30d" | "never";

export interface DeviceDescription {
  /** The name `cupola devices` shows, e.g. "Chrome on Studio". */
  label: string;
  /** The device model string; the host shows it to tell devices apart. */
  model: string;
  sessionExpiration?: SessionExpiration;
}

/** Body of `POST /api/v1/pairing/claim` for a scanned or pasted link. */
export interface PairingClaimBody {
  offerId: string;
  secret: string;
  publicKey: DevicePublicKeyJwk;
  label: string;
  model: string;
  sessionExpiration: SessionExpiration;
}

/** Body of `POST /api/v1/pairing/code` for a typed human code. */
export interface PairingCodeBody {
  humanCode: string;
  publicKey: DevicePublicKeyJwk;
  label: string;
  model: string;
  sessionExpiration: SessionExpiration;
}

function publicKeyOf(device: DeviceIdentity | DevicePublicKeyJwk): DevicePublicKeyJwk {
  const jwk = "publicJwk" in device ? device.publicJwk : device;
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

export function pairingClaimBody(link: PairingLink, device: DeviceIdentity | DevicePublicKeyJwk, about: DeviceDescription): PairingClaimBody {
  return {
    offerId: link.offerId,
    secret: link.secret,
    publicKey: publicKeyOf(device),
    label: about.label,
    model: about.model,
    sessionExpiration: about.sessionExpiration ?? "never",
  };
}

export function pairingCodeBody(code: string, device: DeviceIdentity | DevicePublicKeyJwk, about: DeviceDescription): PairingCodeBody {
  return {
    humanCode: code.trim(),
    publicKey: publicKeyOf(device),
    label: about.label,
    model: about.model,
    sessionExpiration: about.sessionExpiration ?? "never",
  };
}

/**
 * Checks a challenge the host returned before signing it, as the phone does:
 * same origin, host and device, a sane lifetime, not expired and not issued
 * more than 30 s in the future. Throws {@link ChallengeError}.
 */
export function validateChallenge(challenge: Challenge, expect: { origin: string; hostInstallationId?: string | null; deviceId?: string | null; offerId?: string | null; nowMs?: number }): void {
  const issued = BigInt(challenge.issuedAtMs), expires = BigInt(challenge.expiresAtMs);
  if (challenge.origin !== expect.origin ||
      (expect.hostInstallationId != null && challenge.hostInstallationId !== expect.hostInstallationId) ||
      (expect.deviceId != null && challenge.deviceId !== expect.deviceId) ||
      (expect.offerId != null && challenge.offerId !== expect.offerId) ||
      !challenge.hostInstallationId || !challenge.deviceId || !(issued < expires)) throw new ChallengeError("wrongHost");
  const now = BigInt(Math.floor(expect.nowMs ?? Date.now()));
  if (!(now < expires) || issued > now + 30_000n) throw new ChallengeError("expired");
}

/** Body of `POST /api/v1/pairing/session` (and the sealed renewal answer): the signed challenge. */
export async function signChallenge(challenge: Challenge, device: DeviceIdentity): Promise<{ challengeId: string; signature: string }> {
  return { challengeId: challenge.challengeId, signature: await device.sign(sessionTranscript(challenge)) };
}
