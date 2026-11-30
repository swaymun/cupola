// @effect-diagnostics nodeBuiltinImport:off -- random codes, SHA-256 fingerprints and constant-time comparison.
/**
 * Connecting a browser on this computer with one command (`POST /api/v1/pairing/local` when no
 * "Allow" alert is available): the extension opens a request for its device key and shows
 * `cupola allow 123 456`; the owner runs it in a terminal here (the CLI's loopback capability)
 * and the request is approved. This file is the state of those requests, with the clock passed in.
 *
 * - One request at a time. A new request (a page reload, another browser) replaces the waiting
 *   one; its code stops working at once.
 * - A code lives `LOCAL_CODE_LIFETIME_MS`, works once, and `LOCAL_CODE_MAX_TRIES` wrong codes
 *   end the request.
 * - The request is bound to the browser's key: only that key's checks see the approval, and the
 *   approval is a claim for that key alone.
 */
import * as NodeCrypto from "node:crypto";

import type { Challenge, DevicePublicKeyJwk } from "@cupola/api/protocol";

/** How long a code shown on the connect page can be approved. */
export const LOCAL_CODE_LIFETIME_MS = 10n * 60n * 1000n;
/** Wrong codes a request takes: the last one ends it. */
export const LOCAL_CODE_MAX_TRIES = 3;
/** Six decimal digits, shown `123 456`, like the verification code a phone shows. */
const CODE_LENGTH = 6;
/** Ended requests and spent codes remembered for a plain answer; older ones answer "unknown". */
const REMEMBERED = 32;

export type EndReason = "expired" | "tooManyTries" | "replaced" | "used";

/** What the browser asked for: a claim of its key, made when the owner allows it. */
export interface LocalRequest {
  readonly publicKey: DevicePublicKeyJwk;
  readonly label: string;
  readonly model: string | undefined;
  readonly sessionExpiration: string;
  /** The loopback route the browser dialed; the challenge repeats it. */
  readonly origin: string;
}

interface Waiting {
  readonly state: "waiting";
  readonly code: string;
  readonly thumbprint: string;
  readonly fingerprint: string;
  readonly request: LocalRequest;
  readonly expiresAtMs: bigint;
  tries: number;
}

interface Allowed {
  readonly state: "allowed";
  readonly code: string;
  readonly thumbprint: string;
  readonly fingerprint: string;
  readonly request: LocalRequest;
  readonly deviceId: string;
  readonly challenge: Challenge;
}

export type LocalEntry = Waiting | Allowed;

export type CheckAnswer =
  | { readonly state: "waiting"; readonly expiresAtMs: bigint }
  | { readonly state: "allowed"; readonly deviceId: string; readonly challenge: Challenge }
  | { readonly state: "ended"; readonly reason: EndReason | "unknown" };

export type AllowAnswer =
  | { readonly ok: true; readonly entry: Waiting }
  | { readonly ok: false; readonly refusal: "malformed" | "none" | "expired" | "used" | "replaced" | "ended" }
  | { readonly ok: false; readonly refusal: "mismatch"; readonly triesLeft: number };

/** RFC 7638 JWK thumbprint (SHA-256) of an EC key, base64url. */
export function jwkThumbprint(key: DevicePublicKeyJwk): string {
  const canonical = `{"crv":${JSON.stringify(key.crv)},"kty":${JSON.stringify(key.kty)},"x":${JSON.stringify(key.x)},"y":${JSON.stringify(key.y)}}`;
  return NodeCrypto.createHash("sha256").update(canonical, "utf8").digest("base64url");
}

/**
 * What a person compares between the terminal and the connect page: the first 4 bytes of the key's
 * RFC 7638 thumbprint in hex, `1a2b 3c4d`. The extension computes the same from its own key.
 */
export function keyFingerprint(key: DevicePublicKeyJwk): string {
  const hex = Buffer.from(jwkThumbprint(key), "base64url").subarray(0, 4).toString("hex");
  return `${hex.slice(0, 4)} ${hex.slice(4)}`;
}

/** A fresh code, `123 456`. */
export function newLocalCode(): string {
  const code = NodeCrypto.randomInt(10 ** CODE_LENGTH).toString().padStart(CODE_LENGTH, "0");
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** A typed or pasted code in its shown form, or undefined when it cannot be one (with or without spaces or dashes). */
export function normalizeLocalCode(text: string): string | undefined {
  const plain = text.replace(/[\s-]/g, "");
  if (!new RegExp(`^[0-9]{${CODE_LENGTH}}$`).test(plain)) return undefined;
  return `${plain.slice(0, 3)} ${plain.slice(3)}`;
}

const sameCode = (left: string, right: string): boolean => {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

const remember = <K, V>(map: Map<K, V>, key: K, value: V): void => {
  map.delete(key);
  map.set(key, value);
  while (map.size > REMEMBERED) map.delete(map.keys().next().value as K);
};

export class LocalCodes {
  #current: LocalEntry | undefined;
  /** Why the request of a key ended, by thumbprint. */
  readonly #ended = new Map<string, EndReason>();
  /** Codes that ended, and how: a second `cupola allow` of one says so instead of "no request". */
  readonly #spent = new Map<string, EndReason>();

  #end(entry: LocalEntry, reason: EndReason): void {
    if (this.#current === entry) this.#current = undefined;
    remember(this.#ended, entry.thumbprint, reason);
    remember(this.#spent, entry.code, reason);
  }

  #expire(nowMs: bigint): void {
    const current = this.#current;
    if (current?.state === "waiting" && nowMs >= current.expiresAtMs) this.#end(current, "expired");
    if (current?.state === "allowed" && nowMs >= current.challenge.expiresAtMs) this.#end(current, "used");
  }

  /** The current request, when it is still for `thumbprint` and already allowed (a page reloaded after the owner allowed it). */
  allowedFor(thumbprint: string, nowMs: bigint): Allowed | undefined {
    this.#expire(nowMs);
    const current = this.#current;
    return current?.state === "allowed" && current.thumbprint === thumbprint ? current : undefined;
  }

  /** Opens a request with a new code; the previous one, from any browser, ends ("replaced"). */
  open(request: LocalRequest, nowMs: bigint, code: string = newLocalCode()): Waiting {
    const previous = this.#current;
    if (previous !== undefined) this.#end(previous, previous.state === "allowed" ? "used" : "replaced");
    const thumbprint = jwkThumbprint(request.publicKey);
    this.#ended.delete(thumbprint);
    const entry: Waiting = {
      state: "waiting",
      code,
      thumbprint,
      fingerprint: keyFingerprint(request.publicKey),
      request,
      expiresAtMs: nowMs + LOCAL_CODE_LIFETIME_MS,
      tries: 0,
    };
    this.#current = entry;
    return entry;
  }

  /** The browser holding `publicKey` asks how its request stands. */
  check(publicKey: DevicePublicKeyJwk, nowMs: bigint): CheckAnswer {
    this.#expire(nowMs);
    const thumbprint = jwkThumbprint(publicKey);
    const current = this.#current;
    if (current !== undefined && current.thumbprint === thumbprint) {
      return current.state === "waiting"
        ? { state: "waiting", expiresAtMs: current.expiresAtMs }
        : { state: "allowed", deviceId: current.deviceId, challenge: current.challenge };
    }
    return { state: "ended", reason: this.#ended.get(thumbprint) ?? "unknown" };
  }

  /**
   * The owner ran `cupola allow <text>`. A match is returned still waiting: the caller makes the
   * claim and then calls `allowed`. A wrong code counts against the waiting request.
   */
  allow(text: string, nowMs: bigint): AllowAnswer {
    this.#expire(nowMs);
    const code = normalizeLocalCode(text);
    const current = this.#current;
    if (code === undefined) {
      // Not a code at all still counts: a waiting request takes only so many guesses.
      if (current?.state === "waiting") return this.#wrong(current);
      return { ok: false, refusal: "malformed" };
    }
    if (current !== undefined && sameCode(current.code, code)) {
      return current.state === "waiting" ? { ok: true, entry: current } : { ok: false, refusal: "used" };
    }
    const spent = this.#spent.get(code);
    if (spent === "expired") return { ok: false, refusal: "expired" };
    if (spent === "used") return { ok: false, refusal: "used" };
    // An older page's code: not a guess at the waiting one.
    if (spent === "replaced") return { ok: false, refusal: "replaced" };
    if (spent === "tooManyTries") return { ok: false, refusal: "ended" };
    if (current?.state === "waiting") return this.#wrong(current);
    return { ok: false, refusal: "none" };
  }

  #wrong(entry: Waiting): AllowAnswer {
    entry.tries += 1;
    const triesLeft = LOCAL_CODE_MAX_TRIES - entry.tries;
    if (triesLeft <= 0) this.#end(entry, "tooManyTries");
    return { ok: false, refusal: "mismatch", triesLeft: Math.max(0, triesLeft) };
  }

  /** The claim for `entry` was made and confirmed: its browser's next check gets the challenge. */
  allowed(entry: Waiting, deviceId: string, challenge: Challenge): Allowed | undefined {
    if (this.#current !== entry) return undefined;
    remember(this.#spent, entry.code, "used");
    const next: Allowed = {
      state: "allowed",
      code: entry.code,
      thumbprint: entry.thumbprint,
      fingerprint: entry.fingerprint,
      request: entry.request,
      deviceId,
      challenge,
    };
    this.#current = next;
    return next;
  }
}
