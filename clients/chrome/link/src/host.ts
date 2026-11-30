// The host key pin and host proof (`wonder-host-proof-v1`), checked as
// crates/wonder-api/src/pairing_protocol.rs `verify_host_proof` checks them.

import { equalBytes, fromBase64Url, sha256, toBase64Url, utf8, type Bytes } from "./encoding.ts";
import { verifySignature } from "./identity.ts";

export const HOST_PROOF_DOMAIN = "wonder-host-proof-v1";

/** DER header of a P-256 SubjectPublicKeyInfo; the 65-byte uncompressed point follows. */
export const P256_SPKI_PREFIX: Bytes = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

/** The host's answer from `/api/v1/host/proof` and in the sealed welcome. */
export interface HostProof {
  /** base64url SPKI DER of the host's P-256 key. */
  hostKey: string;
  /** base64url raw r||s. */
  signature: string;
}

export type HostProofFailure = "invalidOrigin" | "invalidNonce" | "invalidHostKey" | "pinMismatch" | "invalidSignature";

/** Why a host proof was refused; `reason` matches the host's `HostProofError`. */
export class HostProofError extends Error {
  override name = "HostProofError";
  constructor(readonly reason: HostProofFailure) {
    super("This computer's key does not match the one from pairing. Pair it again.");
  }
}

/** The pin a device saves at pairing: base64url SHA-256 of the host key's SPKI DER. */
export async function hostKeyPin(spki: Uint8Array): Promise<string> {
  return toBase64Url(await sha256(spki));
}

/** `char::is_control`: Unicode general category Cc. */
function hasControl(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

/** The signed text; throws `invalidOrigin`/`invalidNonce` where the host would. */
export function hostProofTranscript(origin: string, nonce: string): Bytes {
  if (origin.length === 0 || utf8(origin).length > 2048 || hasControl(origin)) throw new HostProofError("invalidOrigin");
  if (nonce.length < 16 || nonce.length > 128 || !/^[A-Za-z0-9_-]+$/.test(nonce)) throw new HostProofError("invalidNonce");
  return utf8(`${HOST_PROOF_DOMAIN}\n${origin}\n${nonce}`);
}

/**
 * Resolves when `proof` was made by the key pinned as `pin`, over this `origin`
 * and `nonce`; otherwise throws {@link HostProofError}. Order of checks follows the host.
 */
export async function verifyHostProof(pin: string, origin: string, nonce: string, proof: HostProof): Promise<void> {
  const transcript = hostProofTranscript(origin, nonce);
  let spki: Bytes;
  try {
    spki = fromBase64Url(proof.hostKey);
  } catch {
    throw new HostProofError("invalidHostKey");
  }
  if (spki.length !== P256_SPKI_PREFIX.length + 65 || !equalBytes(spki.subarray(0, P256_SPKI_PREFIX.length), P256_SPKI_PREFIX)) {
    throw new HostProofError("invalidHostKey");
  }
  if (!equalBytes(utf8(await hostKeyPin(spki)), utf8(pin))) throw new HostProofError("pinMismatch");
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    throw new HostProofError("invalidHostKey");
  }
  if (typeof proof.signature !== "string" || !(await verifySignature(key, proof.signature, transcript))) {
    throw new HostProofError("invalidSignature");
  }
}
