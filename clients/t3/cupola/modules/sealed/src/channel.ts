// @effect-diagnostics nodeBuiltinImport:off -- X25519, HKDF-SHA256, ChaCha20-Poly1305 and SHA-256 come from node:crypto (OpenSSL); nothing is hand-rolled.
/**
 * Sealed Wonder RPC: the frames of `/api/v1/rpc/sealed`, encrypted end to end between the client
 * and this host so a relay that ends TLS sees only ciphertext. Ported from
 * crates/wonderd/src/rpc/sealed.rs, one function per Rust function.
 *
 * The handshake is two JSON text messages; everything after is binary:
 * 1. client: `{"v":"wonder-sealed-v1","clientKey":<X25519 public, base64url>}`
 * 2. host: `{"serverKey":<X25519 public>,"proof":<HostProof>}`, the host key's signature over the
 *    origin the client dialed and `handshakeNonce` of both keys.
 *
 * Both sides then derive one ChaCha20-Poly1305 key per direction with HKDF-SHA256 over the X25519
 * secret, salted with the transcript hash. Each frame's nonce is its position in that direction,
 * so a dropped, reordered, replayed or altered frame fails to open and the connection ends.
 *
 * All cryptography is node:crypto. Where the port differs from Rust is listed in ../README.md.
 */
import * as NodeCrypto from "node:crypto";

import { type HostKey, type HostProof, verifyHostProof } from "@cupola/api/protocol";
import * as Result from "effect/Result";

/** crates/wonderd/src/rpc/sealed.rs VERSION */
export const VERSION = "wonder-sealed-v1";
/** crates/wonderd/src/rpc/sealed.rs CLIENT_TO_HOST */
const CLIENT_TO_HOST = "wonder-sealed-v1 client to host";
/** crates/wonderd/src/rpc/sealed.rs HOST_TO_CLIENT */
const HOST_TO_CLIENT = "wonder-sealed-v1 host to client";
/** crates/wonderd/src/rpc/sealed.rs MAX_HANDSHAKE_BYTES: the largest handshake message either side reads, in UTF-8 bytes. */
export const MAX_HANDSHAKE_BYTES = 4 * 1024;
/** crates/wonderd/src/rpc/sealed.rs TAG_BYTES */
export const TAG_BYTES = 16;

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
/** `u64::MAX`: a direction at this counter has no nonce left. */
const U64_MAX = (1n << 64n) - 1n;
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

/** crates/wonderd/src/rpc/sealed.rs SealedError (the variants, as the oracle names them) */
export type SealedErrorReason = "handshake" | "hostProof" | "frame" | "exhausted";

/** crates/wonderd/src/rpc/sealed.rs SealedError */
export class SealedError {
  readonly _tag = "SealedError";
  readonly reason: SealedErrorReason;

  constructor(reason: SealedErrorReason) {
    this.reason = reason;
  }

  /** crates/wonderd/src/rpc/sealed.rs `impl Display for SealedError` */
  get message(): string {
    switch (this.reason) {
      case "handshake":
        return "The computer did not complete a secure connection.";
      case "hostProof":
        return "This computer's key does not match the one from pairing. Pair it again.";
      case "frame":
        return "The secure connection was interrupted.";
      case "exhausted":
        return "The secure connection ran too long. Reconnect.";
    }
  }

  toString(): string {
    return this.message;
  }
}

const refuse = <A = never>(reason: SealedErrorReason): Result.Result<A, SealedError> =>
  Result.fail(new SealedError(reason));

// ---------------------------------------------------------------------------------------------
// serde_json, for the few small messages of this channel
// ---------------------------------------------------------------------------------------------

/** A JSON value that keeps every object member, so a repeated key is seen as serde sees it. */
type Json =
  | { readonly kind: "scalar"; readonly value: null | boolean | number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "array"; readonly items: ReadonlyArray<Json> }
  | { readonly kind: "object"; readonly members: ReadonlyArray<readonly [string, Json]> };

const isJsonSpace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

/**
 * `serde_json::from_str` up to the typed decoders below: `JSON.parse` decides whether `text` is
 * JSON (and decodes each string and number); the walk only finds where each member starts, which
 * `JSON.parse` cannot report because it keeps the last of two equal keys.
 */
const parseJson = (text: string): Json | undefined => {
  // A Rust `&str` cannot hold a lone surrogate; such text never reaches the Rust parser.
  if (!text.isWellFormed()) return undefined;
  const decode = (source: string): unknown => {
    try {
      return JSON.parse(source) as unknown;
    } catch {
      return undefined;
    }
  };
  if (decode(text) === undefined) return undefined;

  let at = 0;
  const skipSpace = (): void => {
    while (at < text.length && isJsonSpace(text.charCodeAt(at))) at += 1;
  };
  const stringToken = (): string | undefined => {
    const start = at;
    at += 1;
    while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    at += 1;
    const value = decode(text.slice(start, at));
    return typeof value === "string" ? value : undefined;
  };
  const value = (): Json | undefined => {
    skipSpace();
    const first = text[at];
    if (first === '"') {
      const string = stringToken();
      return string === undefined ? undefined : { kind: "string", value: string };
    }
    if (first === "[") {
      at += 1;
      const items: Array<Json> = [];
      skipSpace();
      while (text[at] !== "]") {
        const item = value();
        if (item === undefined) return undefined;
        items.push(item);
        skipSpace();
        if (text[at] === ",") at += 1;
      }
      at += 1;
      return { kind: "array", items };
    }
    if (first === "{") {
      at += 1;
      const members: Array<readonly [string, Json]> = [];
      skipSpace();
      while (text[at] !== "}") {
        const key = stringToken();
        skipSpace();
        at += 1; // the colon
        const member = value();
        if (key === undefined || member === undefined) return undefined;
        members.push([key, member]);
        skipSpace();
        if (text[at] === ",") at += 1;
        skipSpace();
      }
      at += 1;
      return { kind: "object", members };
    }
    const start = at;
    while (at < text.length && !isJsonSpace(text.charCodeAt(at)) && !",]}".includes(text[at]!)) {
      at += 1;
    }
    const scalar = decode(text.slice(start, at));
    return scalar === null || typeof scalar === "boolean" || typeof scalar === "number"
      ? { kind: "scalar", value: scalar }
      : undefined;
  };
  return value();
};

/** serde's `String`: a JSON string; serde_json refuses a lone surrogate escape in one it reads. */
const stringField = (json: Json | undefined): string | undefined =>
  json !== undefined && json.kind === "string" && json.value.isWellFormed()
    ? json.value
    : undefined;

/**
 * What `#[derive(Deserialize)]` reads for a struct. From an object: each field once (a repeated
 * field is refused), every field present, and an unknown field refused under `deny_unknown_fields`
 * and ignored without it. From an array: exactly the fields in declaration order, which the
 * derived visitor also accepts (README "Known Rust quirks").
 */
const structFields = <const Names extends ReadonlyArray<string>>(
  json: Json | undefined,
  names: Names,
  denyUnknownFields: boolean,
): { readonly [Name in Names[number]]: Json } | undefined => {
  if (json === undefined) return undefined;
  const found = new Map<string, Json>();
  if (json.kind === "array") {
    if (json.items.length !== names.length) return undefined;
    names.forEach((name, index) => found.set(name, json.items[index]!));
  } else if (json.kind === "object") {
    for (const [key, member] of json.members) {
      // serde_json reads a struct's key as a string and refuses a lone surrogate escape in it.
      if (!key.isWellFormed()) return undefined;
      if (!names.includes(key)) {
        if (denyUnknownFields) return undefined;
        continue;
      }
      if (found.has(key)) return undefined;
      found.set(key, member);
    }
    if (found.size !== names.length) return undefined;
  } else {
    return undefined;
  }
  return Object.fromEntries(found) as { readonly [Name in Names[number]]: Json };
};

/** `serde_json::from_slice`: the bytes as UTF-8 (a byte order mark is not JSON), then the text. */
const parseJsonBytes = (bytes: Uint8Array): Json | undefined => {
  try {
    return parseJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
};

/** `URL_SAFE_NO_PAD.encode` */
const base64UrlEncode = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/**
 * `URL_SAFE_NO_PAD.decode`: refuses padding, a character outside the URL-safe alphabet, an
 * impossible length and trailing bits that are not zero (the text must be what encoding gives).
 */
const base64UrlDecode = (text: string): Uint8Array | undefined => {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
  const bytes = new Uint8Array(Buffer.from(text, "base64url"));
  return base64UrlEncode(bytes) === text ? bytes : undefined;
};

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------

/** crates/wonderd/src/rpc/sealed.rs Hello (`rename_all = "camelCase"`, `deny_unknown_fields`) */
export interface Hello {
  readonly v: string;
  readonly clientKey: string;
}

/** crates/wonderd/src/rpc/sealed.rs Welcome (`rename_all = "camelCase"`, `deny_unknown_fields`) */
export interface Welcome {
  readonly serverKey: string;
  readonly proof: HostProof;
}

/** `serde_json::from_str::<Hello>` */
export function parseHello(text: string): Result.Result<Hello, SealedError> {
  const fields = structFields(parseJson(text), ["v", "clientKey"], true);
  const v = stringField(fields?.v);
  const clientKey = stringField(fields?.clientKey);
  if (v === undefined || clientKey === undefined) return refuse("handshake");
  return Result.succeed({ v, clientKey });
}

/**
 * `serde_json::from_str::<Welcome>`. The welcome itself is `deny_unknown_fields`; its `proof`
 * (crates/wonder-api/src/pairing_protocol.rs HostProof) is not, so an unknown field there is ignored.
 */
export function parseWelcome(text: string): Result.Result<Welcome, SealedError> {
  const fields = structFields(parseJson(text), ["serverKey", "proof"], true);
  const proof = structFields(fields?.proof, ["hostKey", "signature"], false);
  const serverKey = stringField(fields?.serverKey);
  const hostKey = stringField(proof?.hostKey);
  const signature = stringField(proof?.signature);
  if (serverKey === undefined || hostKey === undefined || signature === undefined) {
    return refuse("handshake");
  }
  return Result.succeed({ serverKey, proof: { hostKey, signature } });
}

/** `serde_json::to_string(&Hello { .. })` */
export const helloText = (hello: Hello): string =>
  JSON.stringify({ v: hello.v, clientKey: hello.clientKey });

/** `serde_json::to_string(&Welcome { .. })`: `serverKey`, then `proof` as `hostKey`, `signature`. */
export const welcomeText = (welcome: Welcome): string =>
  JSON.stringify({
    serverKey: welcome.serverKey,
    proof: { hostKey: welcome.proof.hostKey, signature: welcome.proof.signature },
  });

/**
 * crates/wonderd/src/rpc/sealed.rs Opening, with RenewRequest inline. The client's first sealed
 * frame: `{"session":<token>}` with the session it holds, or `{"renew":{"deviceId":<id>}}` when
 * that session has ended and the device will sign a fresh challenge for a new one.
 */
export type Opening =
  | { readonly _tag: "Session"; readonly session: string }
  | { readonly _tag: "Renew"; readonly deviceId: string };

/**
 * `serde_json::from_slice::<Opening>`: an externally tagged enum, so an object with exactly one
 * key naming the variant. Rust's caller gets `None` for any refusal; here it is `handshake` (the
 * opening is not a message this version reads) and the caller closes the connection the same way.
 */
export function parseOpening(bytes: Uint8Array): Result.Result<Opening, SealedError> {
  const json = parseJsonBytes(bytes);
  if (json === undefined || json.kind !== "object" || json.members.length !== 1) {
    return refuse("handshake");
  }
  const [variant, content] = json.members[0]!;
  if (variant === "session") {
    const session = stringField(content);
    return session === undefined
      ? refuse("handshake")
      : Result.succeed({ _tag: "Session", session });
  }
  if (variant === "renew") {
    const deviceId = stringField(structFields(content, ["deviceId"], true)?.deviceId);
    return deviceId === undefined
      ? refuse("handshake")
      : Result.succeed({ _tag: "Renew", deviceId });
  }
  return refuse("handshake");
}

/**
 * `serde_json::from_slice::<RenewAnswer>` (crates/wonderd/src/rpc/sealed.rs RenewAnswer): the
 * device's signature over the challenge's canonical transcript. Any refusal is `handshake`, as for `parseOpening`.
 */
export function parseRenewAnswer(
  bytes: Uint8Array,
): Result.Result<{ challengeId: string; signature: string }, SealedError> {
  const fields = structFields(parseJsonBytes(bytes), ["challengeId", "signature"], true);
  const challengeId = stringField(fields?.challengeId);
  const signature = stringField(fields?.signature);
  if (challengeId === undefined || signature === undefined) return refuse("handshake");
  return Result.succeed({ challengeId, signature });
}

/**
 * `serde_json::to_string(&Renewal::Challenge(challenge))`: `{"challenge":<Challenge>}`, where
 * `challengeJson` is the pairing module's serialization of the Challenge.
 */
export function renewalChallenge(challengeJson: string): string {
  return `{"challenge":${challengeJson}}`;
}

/**
 * `serde_json::to_string(&Renewal::Renewed(RenewedSession { .. }))`: the fields in the Rust
 * struct's order, `expiresAtMs` (a `u64`, written as its exact digits) left out when absent.
 */
export function renewalRenewed(session: {
  sessionToken: string;
  csrfToken: string;
  deviceId: string;
  hostInstallationId: string;
  expiresAtMs: bigint | undefined;
}): string {
  const fields = [
    `"sessionToken":${JSON.stringify(session.sessionToken)}`,
    `"csrfToken":${JSON.stringify(session.csrfToken)}`,
    `"deviceId":${JSON.stringify(session.deviceId)}`,
    `"hostInstallationId":${JSON.stringify(session.hostInstallationId)}`,
  ];
  if (session.expiresAtMs !== undefined) {
    fields.push(`"expiresAtMs":${BigInt.asUintN(64, session.expiresAtMs).toString()}`);
  }
  return `{"renewed":{${fields.join(",")}}}`;
}

// ---------------------------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------------------------

/**
 * crates/wonderd/src/rpc/sealed.rs handshake_nonce. The base64url SHA-256 of
 * `wonder-sealed-v1\n‖clientKey‖serverKey`: the nonce the host proof signs, and the key
 * schedule's salt.
 */
export function handshakeNonce(clientKey: Uint8Array, serverKey: Uint8Array): string {
  return base64UrlEncode(transcriptHash(clientKey, serverKey));
}

// crates/wonderd/src/rpc/sealed.rs transcript_hash
export function transcriptHash(clientKey: Uint8Array, serverKey: Uint8Array): Uint8Array {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(VERSION, "utf8");
  hash.update("\n", "utf8");
  hash.update(clientKey);
  hash.update(serverKey);
  return new Uint8Array(hash.digest());
}

// crates/wonderd/src/rpc/sealed.rs x25519_public
function x25519Public(text: string): Result.Result<Uint8Array, SealedError> {
  const bytes = base64UrlDecode(text);
  if (bytes === undefined || bytes.length !== KEY_BYTES) return refuse("handshake");
  return Result.succeed(bytes);
}

/** ring's `EphemeralPrivateKey`, as an OpenSSL key object, with its public key. */
interface Ephemeral {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicKey: Uint8Array;
}

/** The raw 32-byte public key of an X25519 private key. */
const rawPublicKey = (privateKey: NodeCrypto.KeyObject): Uint8Array =>
  new Uint8Array(
    NodeCrypto.createPublicKey(privateKey)
      .export({ format: "der", type: "spki" })
      .subarray(X25519_SPKI_PREFIX.length),
  );

// crates/wonderd/src/rpc/sealed.rs ephemeral
function ephemeral(): Result.Result<Ephemeral, SealedError> {
  try {
    const { privateKey } = NodeCrypto.generateKeyPairSync("x25519");
    return Result.succeed({ privateKey, publicKey: rawPublicKey(privateKey) });
  } catch {
    return refuse("handshake");
  }
}

/**
 * crates/wonderd/src/rpc/sealed.rs schedule. The key schedule: the client-to-host and
 * host-to-client keys from the X25519 secret, salted with the transcript hash. Rust keeps it
 * private; it is exported for the vectors (`tests/contracts/native/sealed-v1.json`).
 */
export function schedule(
  secret: Uint8Array,
  clientKey: Uint8Array,
  serverKey: Uint8Array,
): Result.Result<{ toHost: Uint8Array; toClient: Uint8Array }, SealedError> {
  if (clientKey.length !== KEY_BYTES || serverKey.length !== KEY_BYTES) return refuse("handshake");
  const salt = transcriptHash(clientKey, serverKey);
  try {
    const key = (info: string): Uint8Array =>
      new Uint8Array(NodeCrypto.hkdfSync("sha256", secret, salt, info, KEY_BYTES));
    return Result.succeed({ toHost: key(CLIENT_TO_HOST), toClient: key(HOST_TO_CLIENT) });
  } catch {
    return refuse("handshake");
  }
}

/**
 * crates/wonderd/src/rpc/sealed.rs directions. Rust keeps it private and always starts both
 * counters at 0. `counters` exists only for the vector tests, which seal and open at counters no
 * connection reaches (up to `u64::MAX`); production callers never pass it.
 */
export function directions(
  out: Uint8Array,
  inn: Uint8Array,
  counters?: { out?: bigint; inn?: bigint },
): Result.Result<{ sealer: Sealer; opener: Opener }, SealedError> {
  const outCounter = counters?.out ?? 0n;
  const innCounter = counters?.inn ?? 0n;
  const isU64 = (counter: bigint): boolean => counter >= 0n && counter <= U64_MAX;
  if (out.length !== KEY_BYTES || inn.length !== KEY_BYTES) return refuse("handshake");
  if (!isU64(outCounter) || !isU64(innCounter)) return refuse("handshake");
  return Result.succeed({
    sealer: Sealer.fromKey(Uint8Array.from(out), outCounter),
    opener: Opener.fromKey(Uint8Array.from(inn), innCounter),
  });
}

/** crates/wonderd/src/rpc/sealed.rs channel. Derives both directions' keys; `host` for the host's view. */
function channel(
  privateKey: NodeCrypto.KeyObject,
  peer: Uint8Array,
  clientKey: Uint8Array,
  serverKey: Uint8Array,
  host: boolean,
): Result.Result<{ sealer: Sealer; opener: Opener }, SealedError> {
  let secret: Uint8Array;
  try {
    const publicKey = NodeCrypto.createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, peer]),
      format: "der",
      type: "spki",
    });
    // OpenSSL, as ring, refuses a peer key that yields the all-zero secret.
    secret = new Uint8Array(NodeCrypto.diffieHellman({ privateKey, publicKey }));
  } catch {
    return refuse("handshake");
  }
  // The same refusal, held here too so it does not rest on the OpenSSL build.
  if (secret.length !== KEY_BYTES || secret.every((byte) => byte === 0)) {
    return refuse("handshake");
  }
  const keys = schedule(secret, clientKey, serverKey);
  secret.fill(0);
  if (Result.isFailure(keys)) return Result.fail(keys.failure);
  const { toHost, toClient } = keys.success;
  return host ? directions(toClient, toHost) : directions(toHost, toClient);
}

/**
 * crates/wonderd/src/rpc/sealed.rs accept. The host's half of the handshake: reads the client's
 * hello and returns the welcome to send with the channel it opens.
 */
export function accept(
  hello: string,
  hostKey: HostKey,
  origin: string,
): Result.Result<{ welcome: string; sealer: Sealer; opener: Opener }, SealedError> {
  if (Buffer.byteLength(hello, "utf8") > MAX_HANDSHAKE_BYTES) return refuse("handshake");
  const parsed = parseHello(hello);
  if (Result.isFailure(parsed)) return refuse("handshake");
  if (parsed.success.v !== VERSION) return refuse("handshake");
  const clientKey = x25519Public(parsed.success.clientKey);
  if (Result.isFailure(clientKey)) return Result.fail(clientKey.failure);
  const own = ephemeral();
  if (Result.isFailure(own)) return Result.fail(own.failure);
  const serverKey = own.success.publicKey;
  const proof = hostKey.prove(origin, handshakeNonce(clientKey.success, serverKey));
  if (Result.isFailure(proof)) return refuse("handshake");
  const opened = channel(
    own.success.privateKey,
    clientKey.success,
    clientKey.success,
    serverKey,
    true,
  );
  if (Result.isFailure(opened)) return Result.fail(opened.failure);
  const welcome = welcomeText({ serverKey: base64UrlEncode(serverKey), proof: proof.success });
  return Result.succeed({ welcome, sealer: opened.success.sealer, opener: opened.success.opener });
}

/**
 * crates/wonderd/src/rpc/sealed.rs Initiator. The client's half: `hello` to send, then `finish`
 * with the host's welcome.
 */
export class Initiator {
  readonly #privateKey: NodeCrypto.KeyObject;
  readonly #clientKey: Uint8Array;
  #finished = false;

  private constructor(own: Ephemeral) {
    this.#privateKey = own.privateKey;
    this.#clientKey = own.publicKey;
  }

  /** crates/wonderd/src/rpc/sealed.rs Initiator::new */
  static make(): Result.Result<Initiator, SealedError> {
    return Result.map(ephemeral(), (own) => new Initiator(own));
  }

  /**
   * Test only, with no Rust counterpart (ring's ephemeral key is always random): an initiator
   * with a fixed 32-byte X25519 private key, so the vectors can drive `finish`. Never call it
   * outside tests; a connection's key must come from `make`.
   */
  static fromPrivateKey(bytes: Uint8Array): Result.Result<Initiator, SealedError> {
    if (bytes.length !== KEY_BYTES) return refuse("handshake");
    try {
      const privateKey = NodeCrypto.createPrivateKey({
        key: Buffer.concat([X25519_PKCS8_PREFIX, bytes]),
        format: "der",
        type: "pkcs8",
      });
      return Result.succeed(new Initiator({ privateKey, publicKey: rawPublicKey(privateKey) }));
    } catch {
      return refuse("handshake");
    }
  }

  /** crates/wonderd/src/rpc/sealed.rs Initiator::hello */
  hello(): string {
    return helloText({ v: VERSION, clientKey: base64UrlEncode(this.#clientKey) });
  }

  /**
   * crates/wonderd/src/rpc/sealed.rs Initiator::finish. Checks the host proof against `pin` (from
   * pairing) and the `origin` this client dialed, then opens the channel. Rust takes `self` by
   * value, so one initiator finishes once; here a second call is refused as `handshake`.
   */
  finish(
    welcome: string,
    pin: string,
    origin: string,
  ): Result.Result<{ sealer: Sealer; opener: Opener }, SealedError> {
    if (this.#finished) return refuse("handshake");
    this.#finished = true;
    if (Buffer.byteLength(welcome, "utf8") > MAX_HANDSHAKE_BYTES) return refuse("handshake");
    const parsed = parseWelcome(welcome);
    if (Result.isFailure(parsed)) return refuse("handshake");
    const serverKey = x25519Public(parsed.success.serverKey);
    if (Result.isFailure(serverKey)) return Result.fail(serverKey.failure);
    const nonce = handshakeNonce(this.#clientKey, serverKey.success);
    if (Result.isFailure(verifyHostProof(pin, origin, nonce, parsed.success.proof))) {
      return refuse("hostProof");
    }
    return channel(this.#privateKey, serverKey.success, this.#clientKey, serverKey.success, false);
  }
}

// ---------------------------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------------------------

/**
 * crates/wonderd/src/rpc/sealed.rs nonce: 4 zero bytes, then the u64 counter big-endian. Rust
 * keeps it private; it is exported for the nonce vectors.
 */
export function nonce(counter: bigint): Uint8Array {
  const bytes = new Uint8Array(NONCE_BYTES);
  new DataView(bytes.buffer).setBigUint64(4, BigInt.asUintN(64, counter), false);
  return bytes;
}

/** crates/wonderd/src/rpc/sealed.rs Sealer. Seals one direction's frames in order. */
export class Sealer {
  readonly #key: Uint8Array;
  #counter: bigint;

  private constructor(key: Uint8Array, counter: bigint) {
    this.#key = key;
    this.#counter = counter;
  }

  /** For `directions` only: a connection's keys come from the handshake. */
  static fromKey(key: Uint8Array, counter: bigint): Sealer {
    return new Sealer(key, counter);
  }

  /** crates/wonderd/src/rpc/sealed.rs Sealer::seal */
  seal(plaintext: Uint8Array): Result.Result<Uint8Array, SealedError> {
    if (this.#counter === U64_MAX) return refuse("exhausted");
    let frame: Uint8Array;
    try {
      const cipher = NodeCrypto.createCipheriv(
        "chacha20-poly1305",
        this.#key,
        nonce(this.#counter),
        {
          authTagLength: TAG_BYTES,
        },
      );
      frame = new Uint8Array(
        Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]),
      );
    } catch {
      return refuse("frame");
    }
    this.#counter += 1n;
    return Result.succeed(frame);
  }
}

/** crates/wonderd/src/rpc/sealed.rs Opener. Opens the other direction's frames, which must arrive in order. */
export class Opener {
  readonly #key: Uint8Array;
  #counter: bigint;

  private constructor(key: Uint8Array, counter: bigint) {
    this.#key = key;
    this.#counter = counter;
  }

  /** For `directions` only: a connection's keys come from the handshake. */
  static fromKey(key: Uint8Array, counter: bigint): Opener {
    return new Opener(key, counter);
  }

  /**
   * crates/wonderd/src/rpc/sealed.rs Opener::open. Opens the next frame. After an error the
   * channel is unusable: the caller closes the connection. A refused frame does not advance the
   * counter.
   */
  open(frame: Uint8Array): Result.Result<Uint8Array, SealedError> {
    if (this.#counter === U64_MAX) return refuse("exhausted");
    if (frame.length < TAG_BYTES) return refuse("frame");
    const sealed = frame.subarray(0, frame.length - TAG_BYTES);
    let plaintext: Uint8Array;
    try {
      const decipher = NodeCrypto.createDecipheriv(
        "chacha20-poly1305",
        this.#key,
        nonce(this.#counter),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAuthTag(frame.subarray(frame.length - TAG_BYTES));
      plaintext = new Uint8Array(Buffer.concat([decipher.update(sealed), decipher.final()]));
    } catch {
      return refuse("frame");
    }
    this.#counter += 1n;
    return Result.succeed(plaintext);
  }
}
