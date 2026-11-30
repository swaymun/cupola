// The device's half of `wonder-sealed-v1` (crates/wonderd/src/rpc/sealed.rs,
// apps/native/Sources/WonderPairing/SealedChannel.swift):
//   1. client hello  {"v":"wonder-sealed-v1","clientKey":<X25519 public, base64url>}
//   2. host welcome  {"serverKey":<X25519 public>,"proof":<HostProof>}
// then ChaCha20-Poly1305 per direction, keys from HKDF-SHA256 over the X25519
// secret salted with SHA-256("wonder-sealed-v1\n" || clientKey || serverKey),
// nonce = 4 zero bytes || u64 big-endian frame number, no AAD, 16-byte tag.
//
// X25519, HKDF and SHA-256 are WebCrypto. ChaCha20-Poly1305 is not in
// WebCrypto; it comes from @noble/ciphers, the one crypto dependency.

import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { concat, fromBase64Url, fromUtf8, sha256, toBase64Url, utf8, type Bytes } from "./encoding.ts";
import { HostProofError, verifyHostProof, type HostProof } from "./host.ts";

export const SEALED_VERSION = "wonder-sealed-v1";
export const MAX_HANDSHAKE_BYTES = 4 * 1024;
export const TAG_BYTES = 16;
const CLIENT_TO_HOST = `${SEALED_VERSION} client to host`;
const HOST_TO_CLIENT = `${SEALED_VERSION} host to client`;
const U64_MAX = (1n << 64n) - 1n;
/** PKCS#8 header of an X25519 private key; the 32-byte scalar follows. */
const X25519_PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);

export type SealedFailure =
  /** Not a handshake this version reads. */
  | "handshake"
  /** The host proof is not from the pinned key for this origin. */
  | "hostProof"
  /** A frame failed to open: altered, out of order, replayed or cut short. */
  | "frame"
  /** A direction ran out of frame numbers; open a new connection. */
  | "exhausted";

const MESSAGES: Record<SealedFailure, string> = {
  handshake: "The computer did not complete a secure connection.",
  hostProof: "This computer's key does not match the one from pairing. Pair it again.",
  frame: "The secure connection was interrupted.",
  exhausted: "The secure connection ran too long. Reconnect.",
};

export class SealedError extends Error {
  override name = "SealedError";
  constructor(readonly reason: SealedFailure, options?: { cause?: unknown }) {
    super(MESSAGES[reason], options);
  }
}

/** SHA-256 of `wonder-sealed-v1\n || clientKey || serverKey`: the key schedule's salt. */
export async function transcriptHash(clientKey: Uint8Array, serverKey: Uint8Array): Promise<Bytes> {
  return sha256(concat(utf8(`${SEALED_VERSION}\n`), clientKey, serverKey));
}

/** The nonce the host proof signs: base64url of {@link transcriptHash}. */
export async function handshakeNonce(clientKey: Uint8Array, serverKey: Uint8Array): Promise<string> {
  return toBase64Url(await transcriptHash(clientKey, serverKey));
}

/** `(client to host, host to client)` 32-byte keys from the X25519 secret. */
export async function keySchedule(secret: Uint8Array, clientKey: Uint8Array, serverKey: Uint8Array): Promise<{ toHost: Bytes; toClient: Bytes }> {
  const salt = await transcriptHash(clientKey, serverKey);
  const ikm = await crypto.subtle.importKey("raw", secret as Bytes, "HKDF", false, ["deriveBits"]);
  const expand = async (info: string) =>
    new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(info) }, ikm, 256));
  return { toHost: await expand(CLIENT_TO_HOST), toClient: await expand(HOST_TO_CLIENT) };
}

function nonce(counter: bigint): Bytes {
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setBigUint64(4, counter, false);
  return bytes;
}

/**
 * One connection's two directions. Each frame's nonce is its position in its
 * direction, so frames open only in the order they were sealed: a replayed,
 * dropped, reordered, altered or truncated frame is refused. As on the host, a
 * refused frame leaves the counters where they were; the caller must then close
 * the connection, never retry on it.
 */
export class SealedChannel {
  #outgoing: Bytes;
  #incoming: Bytes;
  #sent = 0n;
  #received = 0n;

  /** `outgoing` seals, `incoming` opens; a client passes (toHost, toClient). */
  constructor(outgoing: Uint8Array, incoming: Uint8Array) {
    if (outgoing.length !== 32 || incoming.length !== 32) throw new SealedError("handshake");
    this.#outgoing = outgoing.slice();
    this.#incoming = incoming.slice();
  }

  /** Frames sealed and opened so far. */
  get counters(): { sent: bigint; received: bigint } {
    return { sent: this.#sent, received: this.#received };
  }

  /** The next outgoing binary frame: ciphertext then 16-byte tag. */
  seal(plaintext: Uint8Array | string): Bytes {
    if (this.#sent === U64_MAX) throw new SealedError("exhausted");
    const data = typeof plaintext === "string" ? utf8(plaintext) : plaintext;
    const frame = chacha20poly1305(this.#outgoing, nonce(this.#sent)).encrypt(data) as Bytes;
    this.#sent += 1n;
    return frame;
  }

  /** Opens the next incoming frame or throws `SealedError("frame")`. */
  open(frame: Uint8Array): Bytes {
    if (this.#received === U64_MAX) throw new SealedError("exhausted");
    if (frame.length < TAG_BYTES) throw new SealedError("frame");
    let plaintext: Bytes;
    try {
      plaintext = chacha20poly1305(this.#incoming, nonce(this.#received)).decrypt(frame) as Bytes;
    } catch (cause) {
      throw new SealedError("frame", { cause });
    }
    this.#received += 1n;
    return plaintext;
  }

  /** {@link open} for a frame that carries UTF-8 JSON. */
  openText(frame: Uint8Array): string {
    const bytes = this.open(frame);
    try {
      return fromUtf8(bytes);
    } catch (cause) {
      throw new SealedError("frame", { cause });
    }
  }
}

/**
 * The client's ephemeral X25519 key for one connection. Send {@link hello},
 * then pass the host's welcome to {@link finish}.
 */
export class SealedInitiator {
  private constructor(private readonly privateKey: CryptoKey, readonly clientKey: Bytes) {}

  /** A fresh non-extractable X25519 key. Throws if this browser's WebCrypto has no X25519. */
  static async create(): Promise<SealedInitiator> {
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
    return new SealedInitiator(pair.privateKey, new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  }

  /** A fixed private scalar, for test vectors only. */
  static async fromPrivateKey(scalar: Uint8Array): Promise<SealedInitiator> {
    if (scalar.length !== 32) throw new SealedError("handshake");
    const privateKey = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8_PREFIX, scalar), { name: "X25519" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", privateKey);
    const clientKey = fromBase64Url(jwk.x!);
    const sealedKey = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8_PREFIX, scalar), { name: "X25519" }, false, ["deriveBits"]);
    return new SealedInitiator(sealedKey, clientKey);
  }

  /** The first text message. */
  hello(): string {
    return JSON.stringify({ v: SEALED_VERSION, clientKey: toBase64Url(this.clientKey) });
  }

  /** The raw X25519 shared secret with `serverKey`; refuses an all-zero (small-order) result. */
  async sharedSecret(serverKey: Uint8Array): Promise<Bytes> {
    let secret: Bytes;
    try {
      const peer = await crypto.subtle.importKey("raw", serverKey as Bytes, { name: "X25519" }, false, []);
      secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer } as EcdhKeyDeriveParams, this.privateKey, 256));
    } catch (cause) {
      throw new SealedError("handshake", { cause });
    }
    if (secret.every((byte) => byte === 0)) throw new SealedError("handshake");
    return secret;
  }

  /**
   * Checks the welcome's host proof against `pin` (saved at pairing) and the
   * `origin` this client dialed, then opens the channel. Throws
   * `SealedError("handshake")` for a malformed welcome and
   * `SealedError("hostProof")` for a proof from another key or origin.
   */
  async finish(welcome: string, expect: { pin: string; origin: string }): Promise<SealedChannel> {
    const parsed = parseWelcome(welcome);
    const nonce = await handshakeNonce(this.clientKey, parsed.serverKey);
    try {
      await verifyHostProof(expect.pin, expect.origin, nonce, parsed.proof);
    } catch (cause) {
      if (cause instanceof HostProofError) throw new SealedError("hostProof", { cause });
      throw cause;
    }
    const secret = await this.sharedSecret(parsed.serverKey);
    const keys = await keySchedule(secret, this.clientKey, parsed.serverKey);
    return new SealedChannel(keys.toHost, keys.toClient);
  }
}

function parseWelcome(welcome: string): { serverKey: Bytes; proof: HostProof } {
  if (utf8(welcome).length > MAX_HANDSHAKE_BYTES) throw new SealedError("handshake");
  let value: unknown;
  try {
    value = JSON.parse(welcome);
  } catch (cause) {
    throw new SealedError("handshake", { cause });
  }
  if (typeof value !== "object" || value === null) throw new SealedError("handshake");
  const { serverKey, proof } = value as { serverKey?: unknown; proof?: unknown };
  if (typeof serverKey !== "string" || typeof proof !== "object" || proof === null) throw new SealedError("handshake");
  const { hostKey, signature } = proof as { hostKey?: unknown; signature?: unknown };
  if (typeof hostKey !== "string" || typeof signature !== "string") throw new SealedError("handshake");
  let key: Bytes;
  try {
    key = fromBase64Url(serverKey);
  } catch (cause) {
    throw new SealedError("handshake", { cause });
  }
  if (key.length !== 32) throw new SealedError("handshake");
  return { serverKey: key, proof: { hostKey, signature } };
}

/** Opens a channel from the two handshake messages: the initiator that sent the hello, and the welcome. */
export function openSealedChannel(initiator: SealedInitiator, welcome: string, expect: { pin: string; origin: string }): Promise<SealedChannel> {
  return initiator.finish(welcome, expect);
}
