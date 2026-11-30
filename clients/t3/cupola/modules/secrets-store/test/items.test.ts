// @effect-diagnostics nodeBuiltinImport:off -- the key files and their modes on disk.
/**
 * The secret stores: `file_key_store_is_private_to_this_user` from crates/wonderd/src/voice.rs
 * `mod tests` under its Rust name, then checks no Rust test has (named in plain words): the
 * T3 Code grant file, and the commands the macOS Keychain and Windows Credential Manager stores
 * run, through a recording process runner (this box has neither).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  grantStore,
  memoryItem,
  type ProcessResult,
  type ProcessRunner,
  type SecretItem,
  voiceKeyStore,
} from "../src/items.ts";

const KEY = "sk-test-not-a-real-key";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);
const mode = (path: string): number => NodeFS.statSync(path).mode & 0o777;
const tempHome = (): string => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-secrets-"));

interface Recorded {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string | undefined;
}

/** A process runner that records each run and answers from `answer`. */
function recorder(answer: (call: Recorded) => ProcessResult): { runner: ProcessRunner; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const runner: ProcessRunner = (command, args, stdin) =>
    Effect.sync(() => {
      const call = { command, args, stdin };
      calls.push(call);
      return answer(call);
    });
  return { runner, calls };
}

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });

async function roundTrip(store: SecretItem): Promise<void> {
  assert.isUndefined(await run(store.read));
  await run(store.write(KEY));
  assert.strictEqual(await run(store.read), KEY);
  await run(store.remove);
  await run(store.remove);
}

describe("crates/wonderd/src/voice.rs mod tests: the key store", () => {
  it("file_key_store_is_private_to_this_user", async () => {
    const dir = tempHome();
    const store = voiceKeyStore(dir, { platform: "linux" });
    assert.isUndefined(await run(store.read));
    await run(store.write(KEY));
    await run(store.write(KEY));
    assert.strictEqual(await run(store.read), KEY);
    const file = NodePath.join(dir, "secrets/voice-openai-key");
    assert.strictEqual(mode(file), 0o600);
    assert.strictEqual(mode(NodePath.dirname(file)), 0o700);
    await run(store.remove);
    await run(store.remove);
    assert.isUndefined(await run(store.read));
  });
});

describe("secret stores beyond the Rust tests", () => {
  it("the memory store keeps one value", async () => {
    await roundTrip(memoryItem());
  });

  it("the T3 Code grant is an owner-only file outside macOS, kept as written", async () => {
    const dir = tempHome();
    const store = grantStore(dir, { platform: "linux" });
    assert.isUndefined(await run(store.read));
    await run(store.write(" grant\n"));
    assert.strictEqual(await run(store.read), " grant\n");
    assert.strictEqual(mode(NodePath.join(dir, "secrets/t3code-grant")), 0o600);
    await run(store.remove);
    await run(store.remove);
    assert.isUndefined(await run(store.read));
  });

  it("a blank voice key file reads as no key", async () => {
    const dir = tempHome();
    NodeFS.mkdirSync(NodePath.join(dir, "secrets"));
    NodeFS.writeFileSync(NodePath.join(dir, "secrets/voice-openai-key"), "  \n");
    assert.isUndefined(await run(voiceKeyStore(dir, { platform: "linux" }).read));
  });

  it("on macOS the key is a login Keychain item per data home, and never on a command line", async () => {
    let saved: string | undefined;
    const { runner, calls } = recorder((call) => {
      const verb = call.args[0] === "-i" ? (call.stdin ?? "").split(" ")[0] : call.args[0];
      if (verb === "find-generic-password") {
        return saved === undefined ? { code: 44, stdout: "", stderr: "not found" } : ok(`${saved}\n`);
      }
      if (verb === "add-generic-password") {
        const hex = /-X ([0-9a-f]+)/.exec(call.stdin ?? "")?.[1] ?? "";
        saved = Buffer.from(hex, "hex").toString("utf8");
        return ok();
      }
      if (verb === "delete-generic-password") {
        if (saved === undefined) return { code: 44, stdout: "", stderr: "not found" };
        saved = undefined;
        return ok();
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    });
    const store = voiceKeyStore("/Users/ada/.cupola", { platform: "darwin", runner, home: "/Users/ada" });
    await roundTrip(store);
    for (const call of calls) {
      assert.strictEqual(call.command, "/usr/bin/security");
      assert.notInclude(call.args.join(" "), KEY, "the key is never an argument");
      assert.notInclude(call.stdin ?? "", KEY, "the key travels as hex");
    }
    const read = calls.find((call) => call.args[0] === "find-generic-password")!;
    assert.deepStrictEqual(read.args, [
      "find-generic-password",
      "-s",
      "com.swaymun.wonder.voice.openai",
      "-a",
      "/Users/ada/.wonder",
      "-w",
    ]);
    const failing = voiceKeyStore("/tmp/dev", {
      platform: "darwin",
      runner: () => Effect.succeed({ code: 51, stdout: "", stderr: "denied" }),
    });
    const refused = await Effect.runPromiseExit(failing.read);
    assert.isTrue(Exit.isFailure(refused));
    assert.include(JSON.stringify(refused), "The Mac Keychain could not be read.");
  });

  it("on Windows the key is a Credential Manager item, passed on standard input", async () => {
    let saved: string | undefined;
    const { runner, calls } = recorder((call) => {
      const request = JSON.parse(call.stdin ?? "{}") as { op: string; target: string; value?: string };
      if (request.op === "read") {
        return saved === undefined ? { code: 3, stdout: "", stderr: "" } : ok(Buffer.from(saved).toString("base64"));
      }
      if (request.op === "write") {
        saved = Buffer.from(request.value ?? "", "base64").toString("utf8");
        return ok();
      }
      saved = undefined;
      return ok();
    });
    const store = voiceKeyStore("C:\\Users\\ada\\.cupola", { platform: "win32", runner });
    await run(store.write(KEY));
    assert.strictEqual(await run(store.read), KEY);
    await run(store.remove);
    assert.isUndefined(await run(store.read));
    for (const call of calls) {
      assert.strictEqual(call.command, "powershell.exe");
      assert.notInclude(call.args.join(" "), KEY);
      assert.notInclude(call.stdin ?? "", KEY, "the key travels as base64");
      assert.include(call.stdin ?? "", "com.swaymun.wonder.voice.openai");
    }
  });
});
