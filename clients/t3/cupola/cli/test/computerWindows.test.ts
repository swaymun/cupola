// @effect-diagnostics nodeBuiltinImport:off -- throwaway helper folders and launchers.
/**
 * crates/wonderd/src/headless/main.rs `distribution_contract_tests`
 * (selected_computer_backend_is_explicit_and_missing_native_never_falls_back) and os_windows.rs
 * computer_helper_launcher: which helper a Windows host runs, read from an installed package's
 * `share\wonder` (scripts/windows/t3-package.ts). Pure path logic, so it runs on any platform.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  computerBackend,
  computerHelperLauncher,
  nativeComputerHelper,
  packagedNativeUnavailable,
  parseComputerBackend,
  windowsComputerEnv,
} from "../src/computerWindows.ts";
import { type Paths } from "../src/paths.ts";
import { daemonCommand } from "../src/supervisor.ts";

const message = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail("expected an error");
};

/** A data folder, and a package's `share\wonder` with the Python helper as t3-package.ts stages it. */
function install(): { root: string; paths: Paths; share: string; [Symbol.dispose](): void } {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-computer-"));
  const paths: Paths = { data: NodePath.join(root, "data"), state: NodePath.join(root, "data", "headless") };
  NodeFS.mkdirSync(paths.state, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(paths.state, "loopback-capability"), "cap\n");
  const share = NodePath.join(root, "share", "wonder");
  NodeFS.mkdirSync(NodePath.join(share, "computer-windows"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(share, "computer-windows", "wonder_computer_windows.py"), "# helper\n");
  return { root, paths, share, [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }) };
}

describe("crates/wonderd/src/headless/main.rs: computer backend", () => {
  it("selected_computer_backend_is_explicit_and_missing_native_never_falls_back", () => {
    assert.strictEqual(parseComputerBackend(undefined, false), "native");
    assert.strictEqual(parseComputerBackend("python", false), "python");
    assert.strictEqual(parseComputerBackend("native", false), "native");
    for (const name of ["", "NATIVE", "other", "native\n"]) {
      assert.match(message(() => parseComputerBackend(name, false)), /WONDER_COMPUTER_BACKEND to python or native/);
    }
    assert.strictEqual(parseComputerBackend(undefined, true), "python");
    assert.strictEqual(parseComputerBackend("native", true), "native");
    assert.strictEqual(parseComputerBackend("python", true), "python");

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-native-"));
    try {
      const path = NodePath.join(directory, "wonder-computer-helper.exe");
      // A source installation without the archive manifest has native sharing only when its helper is there.
      assert.isTrue(packagedNativeUnavailable(directory));
      NodeFS.writeFileSync(path, "fixture");
      assert.isFalse(packagedNativeUnavailable(directory));
      NodeFS.rmSync(path);
      const manifest = NodePath.join(directory, "computer-backends.json");
      NodeFS.writeFileSync(manifest, '{"native":{"included":false}}');
      assert.isTrue(packagedNativeUnavailable(directory));
      const text = message(() => nativeComputerHelper(directory));
      assert.include(text, "not included for this platform");
      assert.include(text, "WONDER_COMPUTER_BACKEND=python");
      assert.notInclude(text, "Reinstall");
      for (const contents of ['{"native":{"included":true}}', "invalid", "{}"]) {
        NodeFS.writeFileSync(manifest, contents);
        assert.isFalse(packagedNativeUnavailable(directory));
        assert.include(message(() => nativeComputerHelper(directory)), "Reinstall");
      }
      NodeFS.writeFileSync(path, "fixture");
      assert.strictEqual(nativeComputerHelper(directory), path);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("the saved backend is read when the environment names none", () => {
    using fixture = install();
    NodeFS.writeFileSync(NodePath.join(fixture.share, "computer-backends.json"), '{"native":{"included":false}}');
    assert.strictEqual(computerBackend(fixture.paths, {}, fixture.share), "python");
    NodeFS.writeFileSync(NodePath.join(fixture.paths.state, "computer-backend"), "native\n");
    assert.strictEqual(computerBackend(fixture.paths, {}, fixture.share), "native");
    // The environment wins over the saved choice.
    assert.strictEqual(computerBackend(fixture.paths, { WONDER_COMPUTER_BACKEND: "python" }, fixture.share), "python");
  });
});

describe("crates/wonderd/src/headless/os_windows.rs: computer_helper_launcher", () => {
  it("a package without the native helper runs the Python helper through a launcher in the state folder", () => {
    using fixture = install();
    NodeFS.writeFileSync(NodePath.join(fixture.share, "computer-backends.json"), '{"native":{"included":false}}');
    const python = NodePath.join(fixture.root, "Python 3.12", "python.exe");
    const launcher = computerHelperLauncher(fixture.paths, { WONDER_COMPUTER_PYTHON: python }, fixture.share);
    assert.strictEqual(launcher, NodePath.join(fixture.paths.state, "computer-helper.cmd"));
    const script = NodeFS.realpathSync(NodePath.join(fixture.share, "computer-windows", "wonder_computer_windows.py"));
    // CRLF, both paths quoted, every argument passed on.
    assert.strictEqual(NodeFS.readFileSync(launcher, "utf8"), `@echo off\r\n"${python}" -X utf8 "${script}" %*\r\n`);
  });

  it("with no WONDER_COMPUTER_PYTHON, python on PATH runs the helper", () => {
    using fixture = install();
    NodeFS.writeFileSync(NodePath.join(fixture.share, "computer-backends.json"), '{"native":{"included":false}}');
    const bin = NodePath.join(fixture.root, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(NodePath.join(bin, "python.exe"), "");
    const launcher = computerHelperLauncher(fixture.paths, { PATH: bin }, fixture.share);
    assert.include(NodeFS.readFileSync(launcher, "utf8"), `"${NodePath.join(bin, "python.exe")}" -X utf8 `);
    assert.match(message(() => computerHelperLauncher(fixture.paths, { PATH: "" }, fixture.share)), /Python was not found; set WONDER_COMPUTER_PYTHON/);
  });

  it("a path a launcher cannot quote is refused", () => {
    using fixture = install();
    NodeFS.writeFileSync(NodePath.join(fixture.share, "computer-backends.json"), '{"native":{"included":false}}');
    for (const python of ['C:\\a"b\\python.exe', "C:\\100%\\python.exe", "C:\\a\r\nb\\python.exe"]) {
      assert.strictEqual(
        message(() => computerHelperLauncher(fixture.paths, { WONDER_COMPUTER_PYTHON: python }, fixture.share)),
        "the computer helper path cannot be used in a launcher",
      );
    }
  });

  it("the native helper of a package that includes it is run directly; WONDER_COMPUTER_USE_BIN wins", () => {
    using fixture = install();
    const helper = NodePath.join(fixture.share, "wonder-computer-helper.exe");
    NodeFS.writeFileSync(NodePath.join(fixture.share, "computer-backends.json"), '{"native":{"included":true}}');
    assert.include(message(() => computerHelperLauncher(fixture.paths, {}, fixture.share)), "Reinstall the complete Cupola archive");
    NodeFS.writeFileSync(helper, "fixture");
    assert.strictEqual(computerHelperLauncher(fixture.paths, {}, fixture.share), helper);
    const own = NodePath.join(fixture.root, "own-helper.exe");
    assert.strictEqual(message(() => computerHelperLauncher(fixture.paths, { WONDER_COMPUTER_USE_BIN: own }, fixture.share)), "WONDER_COMPUTER_USE_BIN does not name a file");
    NodeFS.writeFileSync(own, "");
    assert.strictEqual(computerHelperLauncher(fixture.paths, { WONDER_COMPUTER_USE_BIN: own }, fixture.share), own);
  });

  it("a package missing its Python helper says what to reinstall", () => {
    using fixture = install();
    NodeFS.rmSync(NodePath.join(fixture.share, "computer-windows"), { recursive: true });
    assert.strictEqual(
      message(() => computerHelperLauncher(fixture.paths, { WONDER_COMPUTER_BACKEND: "python", WONDER_COMPUTER_PYTHON: "python.exe" }, fixture.share)),
      "the Windows computer helper is not installed (share\\wonder\\computer-windows)",
    );
  });

  it("daemon_command passes the helper only on Windows with computer viewing on", () => {
    using fixture = install();
    NodeFS.writeFileSync(NodePath.join(fixture.share, "computer-backends.json"), '{"native":{"included":false}}');
    const env = { WONDER_COMPUTER_PYTHON: "C:\\Python\\python.exe" };
    assert.deepStrictEqual(windowsComputerEnv(fixture.paths, { computer: true }, env, "win32", fixture.share), {
      WONDER_COMPUTER_USE_ENABLED: "1",
      WONDER_COMPUTER_USE_BIN: NodePath.join(fixture.paths.state, "computer-helper.cmd"),
    });
    assert.deepStrictEqual(windowsComputerEnv(fixture.paths, { computer: false }, env, "win32", fixture.share), {});
    // Linux and macOS resolve their own helpers; this file is Windows only.
    assert.deepStrictEqual(windowsComputerEnv(fixture.paths, { computer: true }, env, "linux", fixture.share), {});
  });

  it("daemonCommand lays the Windows helper over the server's environment", () => {
    using fixture = install();
    const helper = NodePath.join(fixture.share, "wonder-computer-helper.exe");
    NodeFS.writeFileSync(helper, "");
    const env = { WONDER_COMPUTER_USE_BIN: helper, USERPROFILE: "C:\\Users\\me" };
    const on = daemonCommand(fixture.paths, { computer: true }, env, "win32");
    assert.strictEqual(on.env["WONDER_COMPUTER_USE_ENABLED"], "1");
    assert.strictEqual(on.env["WONDER_COMPUTER_USE_BIN"], helper);
    assert.strictEqual(on.env["HOME"], "C:\\Users\\me");
    assert.isUndefined(daemonCommand(fixture.paths, { computer: false }, env, "win32").env["WONDER_COMPUTER_USE_ENABLED"]);
  });
});
