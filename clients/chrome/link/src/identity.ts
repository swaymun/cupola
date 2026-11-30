// The device identity: an ECDSA P-256 key made by WebCrypto with a
// non-extractable private half, kept in IndexedDB as a CryptoKey (structured
// clone keeps it non-extractable), the browser's counterpart of the phone's
// Secure Enclave key. Signatures are raw r||s, 64 bytes, as CryptoKit and the
// host's p256 crate read them.

import { fromBase64Url, toBase64Url, toHex, utf8, type Bytes } from "./encoding.ts";

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

/** The public key exactly as `POST /api/v1/pairing/claim` takes it. */
export interface DevicePublicKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export class DeviceKeyError extends Error {
  override name = "DeviceKeyError";
}

/** One device key: sign transcripts, and the JWK to send when pairing. */
export class DeviceIdentity {
  private constructor(
    readonly privateKey: CryptoKey,
    readonly publicKey: CryptoKey,
    readonly publicJwk: DevicePublicKeyJwk,
  ) {}

  /** Wraps a key pair after checking its private half cannot be exported. */
  static async fromKeyPair(pair: CryptoKeyPair): Promise<DeviceIdentity> {
    if (pair.privateKey.extractable) throw new DeviceKeyError("The device key must not be extractable.");
    if (pair.privateKey.algorithm.name !== "ECDSA" || (pair.privateKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256") {
      throw new DeviceKeyError("The device key must be ECDSA P-256.");
    }
    return new DeviceIdentity(pair.privateKey, pair.publicKey, await exportPublicJwk(pair.publicKey));
  }

  /** A fresh key; the private half never leaves WebCrypto. */
  static async generate(): Promise<DeviceIdentity> {
    const pair = await crypto.subtle.generateKey(ECDSA, false, ["sign", "verify"]);
    return DeviceIdentity.fromKeyPair(pair);
  }

  /** Raw r||s over `bytes` (SHA-256 inside), 64 bytes. */
  async signBytes(bytes: Uint8Array): Promise<Bytes> {
    return new Uint8Array(await crypto.subtle.sign(SIGN, this.privateKey, bytes as Bytes));
  }

  /** base64url r||s, the `signature` field the host reads. */
  async sign(bytes: Uint8Array): Promise<string> {
    return toBase64Url(await this.signBytes(bytes));
  }
}

/** RFC 7638 JWK thumbprint (SHA-256) of the device key, base64url. */
export async function jwkThumbprint(jwk: DevicePublicKeyJwk): Promise<string> {
  const canonical = `{"crv":${JSON.stringify(jwk.crv)},"kty":${JSON.stringify(jwk.kty)},"x":${JSON.stringify(jwk.x)},"y":${JSON.stringify(jwk.y)}}`;
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(canonical) as Bytes)));
}

/**
 * The key fingerprint a person compares between the connect page and the terminal where
 * `cupola allow` ran: the thumbprint's first 4 bytes in hex, `1a2b 3c4d` (the host's
 * clients/t3/cupola/modules/pairing/src/localCode.ts keyFingerprint).
 */
export async function keyFingerprint(jwk: DevicePublicKeyJwk): Promise<string> {
  const hex = toHex(fromBase64Url(await jwkThumbprint(jwk)).subarray(0, 4));
  return `${hex.slice(0, 4)} ${hex.slice(4)}`;
}

/** `{kty, crv, x, y}` only: no `ext`, `key_ops` or private fields. */
export async function exportPublicJwk(publicKey: CryptoKey): Promise<DevicePublicKeyJwk> {
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y || jwk.d !== undefined) {
    throw new DeviceKeyError("Not a P-256 public key.");
  }
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

/** Imports a device public JWK for verification, refusing anything but 32-byte P-256 coordinates. */
export async function importPublicJwk(jwk: DevicePublicKeyJwk): Promise<CryptoKey> {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || fromBase64Url(jwk.x).length !== 32 || fromBase64Url(jwk.y).length !== 32) {
    throw new DeviceKeyError("Not a P-256 public key.");
  }
  return crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, ECDSA, true, ["verify"]);
}

/** Verifies a raw r||s signature (base64url or bytes) against a P-256 public key. */
export async function verifySignature(publicKey: CryptoKey, signature: string | Uint8Array, bytes: Uint8Array | string): Promise<boolean> {
  let raw: Uint8Array;
  try {
    raw = typeof signature === "string" ? fromBase64Url(signature) : signature;
  } catch {
    return false;
  }
  if (raw.length !== 64) return false;
  const data = typeof bytes === "string" ? utf8(bytes) : bytes;
  return crypto.subtle.verify(SIGN, publicKey, raw as Bytes, data as Bytes);
}

// --- IndexedDB key store -------------------------------------------------

export interface KeyStoreOptions {
  /** Database name; one per extension or test. Default `cupola-link`. */
  database?: string;
  /** Record name inside the database. Default `device`. */
  name?: string;
}

const STORE = "keys";

function openDatabase(database: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new DeviceKeyError("The key store could not be opened."));
    request.onblocked = () => reject(new DeviceKeyError("The key store is open elsewhere in an older version."));
  });
}

async function transact<T>(database: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase(database);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = run(tx.objectStore(STORE));
      let result: T;
      request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new DeviceKeyError("The key store failed."));
      tx.onabort = () => reject(tx.error ?? new DeviceKeyError("The key store write was aborted."));
    });
  } finally {
    db.close();
  }
}

interface StoredKey {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

/** The saved device key, or `null` when there is none. */
export async function loadDeviceIdentity(options: KeyStoreOptions = {}): Promise<DeviceIdentity | null> {
  const stored = await transact<StoredKey | undefined>(options.database ?? "cupola-link", "readonly",
    (store) => store.get(options.name ?? "device") as IDBRequest<StoredKey | undefined>);
  if (!stored) return null;
  return DeviceIdentity.fromKeyPair({ privateKey: stored.privateKey, publicKey: stored.publicKey });
}

/** Saves `identity` as the device key, replacing any previous one. */
export async function saveDeviceIdentity(identity: DeviceIdentity, options: KeyStoreOptions = {}): Promise<void> {
  const record: StoredKey = { privateKey: identity.privateKey, publicKey: identity.publicKey };
  await transact(options.database ?? "cupola-link", "readwrite", (store) => store.put(record, options.name ?? "device"));
}

/** Removes the saved device key (the host must then pair this device again). */
export async function deleteDeviceIdentity(options: KeyStoreOptions = {}): Promise<void> {
  await transact(options.database ?? "cupola-link", "readwrite", (store) => store.delete(options.name ?? "device"));
}

const pending = new Map<string, Promise<DeviceIdentity>>();

/**
 * The saved device key, or a new one saved first. Concurrent callers in one
 * page share a single creation; across pages (tabs, the service worker) the
 * first saved key wins and the others adopt it. A key is only replaced by
 * {@link deleteDeviceIdentity} followed by this call; never implicitly.
 */
export function loadOrCreateDeviceIdentity(options: KeyStoreOptions = {}): Promise<DeviceIdentity> {
  const database = options.database ?? "cupola-link", name = options.name ?? "device";
  const key = JSON.stringify([database, name]);
  let running = pending.get(key);
  if (!running) {
    running = (async () => {
      const existing = await loadDeviceIdentity(options);
      if (existing) return existing;
      const created = await DeviceIdentity.generate();
      // One transaction reads and adds, so a key another page saved meanwhile is kept.
      const record: StoredKey = { privateKey: created.privateKey, publicKey: created.publicKey };
      const db = await openDatabase(database);
      let winner: StoredKey;
      try {
        winner = await new Promise<StoredKey>((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          const store = tx.objectStore(STORE);
          let result = record;
          const read = store.get(name) as IDBRequest<StoredKey | undefined>;
          read.onsuccess = () => {
            if (read.result) result = read.result;
            else store.add(record, name);
          };
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error ?? new DeviceKeyError("The key store failed."));
          tx.onabort = () => reject(tx.error ?? new DeviceKeyError("The key store write was aborted."));
        });
      } finally {
        db.close();
      }
      return winner === record ? created : DeviceIdentity.fromKeyPair(winner);
    })().finally(() => pending.delete(key));
    pending.set(key, running);
  }
  return running;
}
