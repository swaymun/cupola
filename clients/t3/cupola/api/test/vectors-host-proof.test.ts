/**
 * tests/oracle/crypto/host-proof.json, every entry: the host key from its 32-byte secret, its SPKI
 * and pin, byte-exact `wonder-host-proof-v1` proofs, and what `verifyHostProof` answers.
 */
import { assert, describe, it } from "@effect/vitest";

import {
  HOST_PROOF_DOMAIN,
  HostKey,
  type HostProof,
  hostKeyPin,
  hostProofTranscript,
  hostProofWire,
  verifyHostProof,
} from "../src/protocol.ts";
import { base64Url, expectErr, expectOk, type HostProofReason, hex, unhex } from "./helpers.ts";
import { entries, type Fields, flag, loadVectors, onlyKeys, record, text } from "./vectors.ts";

const vectors = loadVectors("host-proof.json");

const proofOf = (value: unknown, what: string): HostProof => {
  const fields = record(value, what);
  onlyKeys(fields, ["hostKey", "signature"], what);
  return {
    hostKey: text(fields["hostKey"], `${what}.hostKey`),
    signature: text(fields["signature"], `${what}.signature`),
  };
};

/** README: `HostProofError` is recorded with a lower-case first letter (`invalidOrigin`). */
const REASONS: Readonly<Record<string, HostProofReason>> = {
  invalidHostKey: "InvalidHostKey",
  invalidOrigin: "InvalidOrigin",
  invalidNonce: "InvalidNonce",
  pinMismatch: "PinMismatch",
  invalidSignature: "InvalidSignature",
};

const keys = (): ReadonlyMap<string, HostKey> => {
  const byLabel = new Map<string, HostKey>();
  for (const entry of entries(vectors["keys"], "keys")) {
    const label = text(entry["label"], "keys label");
    byLabel.set(label, expectOk(HostKey.fromSecretBytes(unhex(text(entry["secretHex"], label))), label));
  }
  return byLabel;
};

describe("crypto oracle: host-proof.json", () => {
  it("the domain is the port's", () => {
    assert.strictEqual(vectors["domain"], HOST_PROOF_DOMAIN);
  });

  it("keys: SPKI and pin from the secret", () => {
    let checked = 0;
    for (const entry of entries(vectors["keys"], "keys")) {
      const what = text(entry["label"], "keys label");
      onlyKeys(entry, ["label", "secretHex", "spkiHex", "hostKey", "pin", "pinOfSpki"], what);
      const secret = unhex(text(entry["secretHex"], what));
      const key = expectOk(HostKey.fromSecretBytes(secret), what);
      const spki = key.publicKeySpki();
      assert.strictEqual(hex(spki), text(entry["spkiHex"], what), `${what} spki`);
      assert.strictEqual(base64Url(spki), text(entry["hostKey"], what), `${what} hostKey`);
      assert.strictEqual(key.pin(), text(entry["pin"], what), `${what} pin`);
      assert.strictEqual(hostKeyPin(spki), text(entry["pinOfSpki"], what), `${what} pinOfSpki`);
      assert.strictEqual(hex(key.toSecretBytes()), hex(secret), `${what} secret`);
      checked += 1;
    }
    assert.isAbove(checked, 0);
  });

  it("proofs: transcript and proof are byte-exact, and verify against the key's pin", () => {
    const byLabel = keys();
    let checked = 0;
    for (const entry of entries(vectors["proofs"], "proofs")) {
      const what = text(entry["id"], "proofs id");
      onlyKeys(entry, ["id", "side", "key", "origin", "nonce", "transcript", "proof"], what);
      const key = byLabel.get(text(entry["key"], what)) ?? assert.fail(`${what}: unknown key`);
      const origin = text(entry["origin"], what);
      const nonce = text(entry["nonce"], what);
      assert.strictEqual(
        expectOk(hostProofTranscript(origin, nonce), what),
        text(entry["transcript"], what),
        `${what} transcript`,
      );
      const recorded = proofOf(entry["proof"], `${what}.proof`);
      const proof = expectOk(key.prove(origin, nonce), what);
      assert.deepStrictEqual(proof, recorded, `${what} proof`);
      assert.deepStrictEqual(Object.keys(hostProofWire(proof)), ["hostKey", "signature"], what);
      expectOk(verifyHostProof(key.pin(), origin, nonce, recorded), `${what} verifies`);
      checked += 1;
    }
    assert.isAbove(checked, 0);
  });

  it("checks: every verdict of verifyHostProof", () => {
    let valid = 0;
    let refused = 0;
    const seen = new Set<string>();
    for (const entry of entries(vectors["checks"], "checks")) {
      const what = text(entry["id"], "checks id");
      onlyKeys(
        entry,
        ["id", "side", "about", "pin", "origin", "nonce", "proof", "valid", "error"],
        what,
      );
      const result = verifyHostProof(
        text(entry["pin"], what),
        text(entry["origin"], what),
        text(entry["nonce"], what),
        proofOf(entry["proof"], `${what}.proof`),
      );
      if ("error" in entry) {
        assert.isFalse("valid" in entry, `${what}: both valid and error`);
        const name = text(entry["error"], what);
        const reason = REASONS[name] ?? assert.fail(`${what}: unknown error ${name}`);
        expectErr(result, reason, what);
        seen.add(reason);
        refused += 1;
      } else {
        assert.isTrue(flag((entry as Fields)["valid"], `${what}.valid`), `${what}.valid`);
        expectOk(result, what);
        valid += 1;
      }
    }
    assert.isAbove(valid, 0, "no accepted proof");
    assert.isAbove(refused, 0, "no refused proof");
    // Every HostProofError has at least one recorded refusal.
    assert.deepStrictEqual([...seen].sort(), Object.values(REASONS).sort());
  });
});
