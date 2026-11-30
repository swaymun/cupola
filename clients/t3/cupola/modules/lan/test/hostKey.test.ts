// @effect-diagnostics nodeBuiltinImport:off -- the tests make a data directory and look at the key file in it.
/**
 * The tests of crates/wonderd/src/lan.rs `mod tests` that concern the host key file and the host
 * proof, each under its Rust name, and the keys of tests/oracle/crypto/host-proof.json read back
 * from a key file. README.md "Rust tests" lists all 14 Rust tests.
 */
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { HostKey, verifyHostProof } from "@cupola/api/protocol";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";

import { HOST_KEY_FILE, hostKey, HostKeyFileError, loadOrCreateHostKey } from "@cupola/module-rpc-core/hostKey";

/** `tempfile::tempdir()`: a data directory removed when the test ends. */
const temporaryDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-lan-"))),
  (directory) => Effect.sync(() => NodeFs.rmSync(directory, { recursive: true, force: true })),
);

const keyFile = (directory: string): string => NodePath.join(directory, HOST_KEY_FILE);

/** The refusal of an effect that must fail. */
const refusalOf = <A>(effect: Effect.Effect<A, HostKeyFileError>): Effect.Effect<HostKeyFileError> =>
  Effect.flip(effect).pipe(Effect.orDie);

interface Vectors {
  readonly keys: ReadonlyArray<{
    readonly label: string;
    readonly secretHex: string;
    readonly spkiHex: string;
    readonly pin: string;
    readonly hostKey: string;
  }>;
  readonly proofs: ReadonlyArray<{
    readonly id: string;
    readonly key: string;
    readonly origin: string;
    readonly nonce: string;
    readonly proof: { readonly hostKey: string; readonly signature: string };
  }>;
}

const vectors = JSON.parse(
  NodeFs.readFileSync(new URL("../../../../../../tests/oracle/crypto/host-proof.json", import.meta.url), "utf8"),
) as Vectors;

describe("crates/wonderd/src/lan.rs mod tests", () => {
  it.effect("host_key_is_created_private_and_kept", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const first = yield* loadOrCreateHostKey(directory);
      const again = yield* loadOrCreateHostKey(directory);
      assert.strictEqual(first.pin(), again.pin());
      if (process.platform !== "win32") {
        assert.strictEqual(NodeFs.statSync(keyFile(directory)).mode & 0o777, 0o600);
      }
      NodeFs.writeFileSync(keyFile(directory), "short");
      const refused = yield* refusalOf(loadOrCreateHostKey(directory));
      assert.strictEqual(refused.kind, "InvalidData");
    }).pipe(Effect.scoped),
  );

  it.effect("the_pairing_link_pin_verifies_the_host_proof_on_its_route_only", () =>
    Effect.gen(function* () {
      // Translated: the key file's part, with the proof made from the loaded key as the route makes
      // it. Left for the rest of the lan port: the pin in the pairing link, the proof fetched over
      // the pinned TLS listener and the router, and the route's refusals (403, 400).
      const directory = yield* temporaryDirectory;
      const tailnet = "https://wonder.example.ts.net";
      const home = "https://127.0.0.1:8443";
      const nonce = "0123456789abcdef0123456789ABCDEF";
      const key = yield* loadOrCreateHostKey(directory);
      const pin = key.pin();
      const proof = yield* Effect.fromResult(key.prove(home, nonce));
      assert.isTrue(Result.isSuccess(verifyHostProof(pin, home, nonce, proof)));
      // Replayed for another route or another challenge.
      const reason = (origin: string, challenge: string, given = proof): string | undefined =>
        Result.match(verifyHostProof(pin, origin, challenge, given), {
          onFailure: (error) => error.reason,
          onSuccess: () => undefined,
        });
      assert.strictEqual(reason(tailnet, nonce), "InvalidSignature");
      assert.strictEqual(reason(home, "fedcba9876543210fedcba9876543210"), "InvalidSignature");

      // A different key at this address cannot pass for the paired host.
      NodeFs.writeFileSync(keyFile(directory), HostKey.generate().toSecretBytes());
      const other = yield* loadOrCreateHostKey(directory);
      const swapped = yield* Effect.fromResult(other.prove(home, nonce));
      assert.strictEqual(reason(home, nonce, swapped), "PinMismatch");
    }).pipe(Effect.scoped),
  );
});

describe("tests/oracle/crypto/host-proof.json through a key file", () => {
  it.effect("each key's secret on disk loads as the key with its pin, SPKI and proofs", () =>
    Effect.gen(function* () {
      assert.isAbove(vectors.keys.length, 0);
      for (const entry of vectors.keys) {
        const directory = yield* temporaryDirectory;
        NodeFs.writeFileSync(keyFile(directory), Buffer.from(entry.secretHex, "hex"));
        const key = yield* hostKey(directory);
        assert.strictEqual(key.pin(), entry.pin, entry.label);
        assert.strictEqual(Buffer.from(key.publicKeySpki()).toString("hex"), entry.spkiHex, entry.label);
        assert.strictEqual(Buffer.from(key.publicKeySpki()).toString("base64url"), entry.hostKey, entry.label);
        // Loading never rewrites the file.
        assert.strictEqual(NodeFs.readFileSync(keyFile(directory)).toString("hex"), entry.secretHex);
        const proofs = vectors.proofs.filter((proof) => proof.key === entry.label);
        for (const recorded of proofs) {
          const proof = yield* Effect.fromResult(key.prove(recorded.origin, recorded.nonce));
          assert.deepStrictEqual(proof, recorded.proof, recorded.id);
        }
      }
      assert.isAbove(vectors.proofs.filter((proof) => proof.key === vectors.keys[0]!.label).length, 0);
    }).pipe(Effect.scoped),
  );
});

describe("the key file's edges", () => {
  it.effect("a new key is 32 bytes, and nothing but the key file is left in the directory", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const key = yield* loadOrCreateHostKey(directory);
      assert.deepStrictEqual(NodeFs.readdirSync(directory), [HOST_KEY_FILE]);
      const stored = NodeFs.readFileSync(keyFile(directory));
      assert.strictEqual(stored.length, 32);
      assert.deepStrictEqual(new Uint8Array(stored), key.toSecretBytes());
    }).pipe(Effect.scoped),
  );

  it.effect("first uses at the same moment agree on one key and leave no temporary file", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const keys = yield* Effect.all(
        Array.from({ length: 12 }, () => loadOrCreateHostKey(directory)),
        { concurrency: "unbounded" },
      );
      const stored = yield* loadOrCreateHostKey(directory);
      assert.deepStrictEqual([...new Set(keys.map((key) => key.pin()))], [stored.pin()]);
      assert.deepStrictEqual(NodeFs.readdirSync(directory), [HOST_KEY_FILE]);
    }).pipe(Effect.scoped),
  );

  it.effect("a damaged file is refused by name and left as it is", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const damaged: ReadonlyArray<Uint8Array> = [
        new Uint8Array(0),
        new Uint8Array(31).fill(7),
        new Uint8Array(33).fill(7),
        // Not a P-256 scalar: zero, and the group order itself.
        new Uint8Array(32),
        Buffer.from("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", "hex"),
      ];
      for (const bytes of damaged) {
        NodeFs.writeFileSync(keyFile(directory), bytes);
        const refused = yield* refusalOf(loadOrCreateHostKey(directory));
        assert.instanceOf(refused, HostKeyFileError);
        assert.strictEqual(refused.kind, "InvalidData");
        assert.strictEqual(refused.message, `${keyFile(directory)} is not a valid host key`);
        assert.deepStrictEqual(new Uint8Array(NodeFs.readFileSync(keyFile(directory))), new Uint8Array(bytes));
        assert.deepStrictEqual(NodeFs.readdirSync(directory), [HOST_KEY_FILE]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("the path in the refusal is the data directory as given", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      NodeFs.writeFileSync(keyFile(directory), "short");
      const refused = yield* refusalOf(loadOrCreateHostKey(`${directory}${NodePath.sep}.`));
      assert.strictEqual(
        refused.message,
        `${directory}${NodePath.sep}.${NodePath.sep}${HOST_KEY_FILE} is not a valid host key`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a failure of the file system is an Io error, and no temporary file stays behind", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      // No data directory: nothing to read, and nowhere to create the key.
      const missing = yield* refusalOf(loadOrCreateHostKey(NodePath.join(directory, "missing")));
      assert.strictEqual(missing.kind, "Io");
      assert.include(missing.message, "ENOENT");
      // The key's name is taken by a directory: reading it fails, and it is not replaced.
      NodeFs.mkdirSync(keyFile(directory));
      const taken = yield* Effect.exit(loadOrCreateHostKey(directory));
      assert.isTrue(Exit.isFailure(taken));
      const refused = yield* refusalOf(loadOrCreateHostKey(directory));
      assert.strictEqual(refused.kind, "Io");
      assert.deepStrictEqual(NodeFs.readdirSync(directory), [HOST_KEY_FILE]);
      assert.isTrue(NodeFs.statSync(keyFile(directory)).isDirectory());
    }).pipe(Effect.scoped),
  );

  it.effect("a name that turns out taken once the key is generated is read, never replaced", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return;
      // A dangling link reads as absent, so the key is generated, and then its name turns out taken.
      const directory = yield* temporaryDirectory;
      const elsewhere = NodePath.join(directory, "elsewhere");
      NodeFs.symlinkSync(elsewhere, keyFile(directory));
      const refused = yield* refusalOf(loadOrCreateHostKey(directory));
      assert.strictEqual(refused.kind, "Io");
      assert.deepStrictEqual(NodeFs.readdirSync(directory), [HOST_KEY_FILE]);
      assert.isFalse(NodeFs.existsSync(elsewhere));
    }).pipe(Effect.scoped),
  );
});
