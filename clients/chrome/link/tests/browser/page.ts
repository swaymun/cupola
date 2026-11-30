// Runs in the Chromium page: the shared cases, plus the key-store checks only a
// browser can make (IndexedDB across a reload, non-extractable private key).
import { cases } from "../cases.ts";
import {
  DeviceIdentity, deleteDeviceIdentity, importPublicJwk, loadDeviceIdentity, loadOrCreateDeviceIdentity,
  sessionTranscript, utf8, verifySignature, type DevicePublicKeyJwk,
} from "../../src/index.ts";

export interface Result { name: string; ok: boolean; error?: string; ms: number }

const STORE = { database: "cupola-link-test" };
const PROBE = utf8("wonder-session-v1\ndevice\nchallenge\nnonce\nhttps://studio.tail1234.ts.net\ninstall\n1\n2");

async function runCases(): Promise<Result[]> {
  const results: Result[] = [];
  for (const item of cases) {
    const start = performance.now();
    try {
      await item.run();
      results.push({ name: item.name, ok: true, ms: performance.now() - start });
    } catch (error) {
      results.push({ name: item.name, ok: false, error: String((error as Error)?.stack ?? error), ms: performance.now() - start });
    }
  }
  return results;
}

/** Before the reload: a fresh device key, saved; returns its public JWK. */
async function saveKey(): Promise<{ jwk: DevicePublicKeyJwk; secureContext: boolean; userAgent: string }> {
  await deleteDeviceIdentity(STORE);
  if (await loadDeviceIdentity(STORE)) throw new Error("delete left a key behind");
  const [a, b] = await Promise.all([loadOrCreateDeviceIdentity(STORE), loadOrCreateDeviceIdentity(STORE)]);
  if (a !== b) throw new Error("concurrent callers made two keys");
  if (a.privateKey.extractable) throw new Error("new key is extractable");
  return { jwk: a.publicJwk, secureContext: isSecureContext, userAgent: navigator.userAgent };
}

/** After the reload: the saved key loads, cannot be exported, and signs for the same public key. */
async function reloadedKey(before: DevicePublicKeyJwk): Promise<Record<string, unknown>> {
  const loaded = await loadDeviceIdentity(STORE);
  if (!loaded) throw new Error("no key after reload");
  const again = await loadOrCreateDeviceIdentity(STORE);
  const exports: string[] = [];
  for (const format of ["pkcs8", "jwk"] as const) {
    try {
      await crypto.subtle.exportKey(format, loaded.privateKey);
      exports.push(`${format}: EXPORTED`);
    } catch (error) {
      exports.push(`${format}: ${(error as Error).name}`);
    }
  }
  const signature = await loaded.sign(PROBE);
  const verifier = await importPublicJwk(before);
  const result = {
    sameJwk: JSON.stringify(loaded.publicJwk) === JSON.stringify(before),
    sameAsLoadOrCreate: JSON.stringify(again.publicJwk) === JSON.stringify(before),
    extractable: loaded.privateKey.extractable,
    usages: loaded.privateKey.usages,
    exports,
    signatureVerifiesWithJwkFromBeforeReload: await verifySignature(verifier, signature, PROBE),
    signatureOverOtherBytesRefused: !(await verifySignature(verifier, signature, sessionTranscript({
      deviceId: "d", challengeId: "c", nonce: "n", origin: "https://o", hostInstallationId: "h", issuedAtMs: 1, expiresAtMs: 2 }))),
  };
  await deleteDeviceIdentity(STORE);
  return result;
}

async function x25519Support(): Promise<string> {
  try {
    await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
    return "supported";
  } catch (error) {
    return `missing: ${(error as Error).name}: ${(error as Error).message}`;
  }
}

Object.assign(globalThis, { linkTests: { runCases, saveKey, reloadedKey, x25519Support, DeviceIdentity } });
document.title = "ready";
