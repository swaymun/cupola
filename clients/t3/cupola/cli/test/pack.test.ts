// @effect-diagnostics nodeBuiltinImport:off -- throwaway install folders.
/**
 * The Linux release's own gates (pack/, src/install.ts), where a clean-box run cannot reach the
 * failing side: a staged package that is not the lockfile's, a glibc need too new, a module URL that
 * would leave the install, a bundled file that requires one the release does not ship, and an installer
 * pointed at a folder that is not an install.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { asciiChunk, isAscii } from "../pack/asciiChunks.ts";
import { nonAsciiChunks } from "../pack/build.ts";
import { unresolvedRequires } from "../pack/bundleChecks.ts";
import { compareVersions, glibcNeeds } from "../pack/elf.ts";
import { bareVersion, closureVersions, compareWithLockfile, parseLockfile } from "../pack/lockfile.ts";
import { rewriteRepoUrls } from "../pack/repoFiles.ts";
import { readReceipt } from "../src/install.ts";

const LOCK = `---
lockfileVersion: '9.0'

importers:

  upstream/apps/server:
    dependencies:
      node-pty:
        specifier: ^1.2.0-beta.15
        version: 1.2.0-beta.15(patch_hash=abc)

packages:

  node-pty@1.2.0-beta.15:
    resolution: {integrity: sha512-pty}

  node-addon-api@7.1.1:
    resolution: {integrity: sha512-addon}

snapshots:

  node-pty@1.2.0-beta.15(patch_hash=abc):
    dependencies:
      node-addon-api: 7.1.1

  node-addon-api@7.1.1: {}
`;

describe("pack: lockfile", () => {
  const lock = parseLockfile(LOCK);

  it("reads an importer's locked version and walks its closure", () => {
    const pty = lock.importerVersion("upstream/apps/server", "node-pty");
    assert.strictEqual(pty, "1.2.0-beta.15(patch_hash=abc)");
    assert.strictEqual(bareVersion(pty!), "1.2.0-beta.15");
    const closure = closureVersions(lock, { "node-pty": pty! });
    assert.deepStrictEqual([...closure.keys()].toSorted(), ["node-addon-api", "node-pty"]);
    assert.deepStrictEqual([...closure.get("node-addon-api")!], ["7.1.1"]);
  });

  it("accepts a stage that is exactly the lockfile's and names every difference", () => {
    assert.deepStrictEqual(compareWithLockfile(lock, lock), []);
    const staged = parseLockfile(
      LOCK.replace("sha512-addon", "sha512-other").replace("packages:\n", "packages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-pad}\n"),
    );
    assert.deepStrictEqual(compareWithLockfile(staged, lock), [
      "left-pad@1.3.0 is not in pnpm-lock.yaml",
      "node-addon-api@7.1.1 has integrity sha512-other, pnpm-lock.yaml has sha512-addon",
    ]);
  });
});

describe("pack: ELF", () => {
  it("reads only the glibc versions a file needs, not the ones it defines", () => {
    const readelf = [
      "Version symbols section '.gnu.version' contains 3 entries:",
      "Version definition section '.gnu.version_d' contains 1 entry:",
      "  0x0000: Rev: 1  Flags: none  Index: 2  Cnt: 1  Name: GLIBC_2.99",
      "Version needs section '.gnu.version_r' contains 1 entry:",
      " Addr: 0x0000000000000000  Offset: 0x000470  Link: 6 (.dynstr)",
      "  000000: Version: 1  File: libc.so.6  Cnt: 3",
      "  0x0010:   Name: GLIBC_2.17  Flags: none  Version: 4",
      "  0x0020:   Name: GLIBC_2.34  Flags: none  Version: 3",
      "  0x0030:   Name: GLIBC_2.2.5  Flags: none  Version: 2",
    ].join("\n");
    assert.deepStrictEqual(glibcNeeds(readelf), ["2.2.5", "2.17", "2.34"]);
    assert.isTrue(compareVersions("2.36", "2.35") > 0);
    assert.isTrue(compareVersions("2.4", "2.35") < 0);
  });
});

describe("pack: requires a bundle cannot follow", () => {
  it("names a bundled file that requires one not shipped beside the chunks, and nothing else", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-pack-requires-"));
    try {
      // jsonc-parser's UMD entry as rolldown wraps it (Cupola.app 2.0.4): the factory's `require` is Node's.
      NodeFS.writeFileSync(
        NodePath.join(dir, "server-DlixlUXz.mjs"),
        [
          "//#region node_modules/.pnpm/jsonc-parser@3.3.1/node_modules/jsonc-parser/lib/umd/main.js",
          "var require_main = __commonJSMin(((exports, module) => { (function(factory) { factory(__require, exports); })(function(require, exports$1) {",
          '\tconst formatter = require("./impl/format");',
          '\tconst edit = require("./impl/edit");',
          "}); }));",
          "//#endregion",
          // Shipped beside the chunk, a package on disk, a built-in and another object's method are all fine.
          'const shipped = __require("./rig/main.json"); const pty = __require("node-pty"); const fs = __require("node:fs");',
          'loader.require("./plugin");',
        ].join("\n"),
      );
      NodeFS.mkdirSync(NodePath.join(dir, "rig"));
      NodeFS.writeFileSync(NodePath.join(dir, "rig/main.json"), "{}");
      const problems = unresolvedRequires(dir);
      assert.strictEqual(problems.length, 1);
      assert.match(problems[0]!, /^server-DlixlUXz\.mjs:3 calls require\("\.\/impl\/format"\), require\("\.\/impl\/edit"\)[,]/);
      assert.match(problems[0]!, /in the bundle's part for node_modules\/\.pnpm\/jsonc-parser@3\.3\.1\/node_modules\/jsonc-parser\/lib\/umd\/main\.js/);
      assert.match(problems[0]!, /BUNDLE_ALIASES/);
      // A path named with its reason is let through, by chunk name without the hash.
      const allowed = { "server: ./impl/format": "test", "server: ./impl/edit": "test" };
      assert.deepStrictEqual(unresolvedRequires(dir, allowed), []);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pack: files modules read from the repository", () => {
  const T3 = NodePath.resolve(import.meta.dirname, "../../..");
  const module = NodePath.join(T3, "cupola/modules/simulators/src/simulators.ts");

  it("points them beside the chunks and copies what they name", () => {
    const found = new Set<string>();
    const code = "readFileSync(new URL(`../../../../../../tests/fixtures/${id}/case.json`, import.meta.url))";
    assert.strictEqual(rewriteRepoUrls(code, module, found), "readFileSync(new URL(`./share/tests/fixtures/${id}/case.json`, import.meta.url))");
    const rig = 'new URL("../../../../../../apps/ios/control/rig/", import.meta.url)';
    assert.strictEqual(rewriteRepoUrls(rig, module, found), 'new URL("./share/apps/ios/control/rig/", import.meta.url)');
    assert.deepStrictEqual([...found].toSorted(), ["apps/ios/control/rig", "tests/fixtures"]);
  });

  it("leaves upstream and in-tree URLs alone and refuses one outside the repository", () => {
    const found = new Set<string>();
    assert.isUndefined(rewriteRepoUrls('new URL("../x.ts", import.meta.url)', module, found));
    assert.isUndefined(rewriteRepoUrls('new URL("../../../../../tests/a", import.meta.url)', NodePath.join(T3, "upstream/apps/server/src/a.ts"), found));
    assert.throws(() => rewriteRepoUrls('new URL("../../../../../../../../etc/passwd", import.meta.url)', module, found), /outside the repository/);
  });
});

describe("pack: chunks in ASCII", () => {
  /** What a chunk's code computes: the value of its last expression, as JSON. */
  const run = (code: string): string => JSON.stringify(new Function(`${code}\nreturn result;`)());

  it("writes every character outside ASCII as an escape that means the same", () => {
    const chunk = [
      "const été = '… → \u{1F600}';",
      "const template = `${été}—café`;",
      "const pattern = /[é\u{1F600}]+’s/u;",
      "const loose = /\u{1F600}|→/;",
      "const object = { 'ü': 1, ñ: 2 };",
      "const result = [été, template, pattern.exec('xé\u{1F600}’s')?.[0], loose.test('\u{1F600}'), loose.test('\u{2192}'), loose.test('x'), Object.keys(object)];",
    ].join("\n");
    const ascii = asciiChunk(chunk);
    assert.isUndefined(ascii.refused);
    assert.isTrue(isAscii(ascii.code!));
    assert.strictEqual(run(ascii.code!), run(chunk));
    // The one thing a program could tell apart: a regular expression's `source` is spelled with the
    // escapes. It matches the same strings, with and without the `u` flag (above).
    assert.strictEqual(new Function(`${ascii.code!}\nreturn loose.source;`)(), String.raw`\ud83d\ude00|\u2192`);
    // A chunk already in ASCII is not written again.
    assert.deepStrictEqual(asciiChunk(ascii.code!), { code: undefined });
  });

  it("leaves a chunk alone, and says why, when an escape would change what it means", () => {
    // A tag reads the raw text: String.raw would return the six characters of the escape.
    const tagged = asciiChunk("const result = String.raw`café`;");
    assert.isUndefined(tagged.code);
    assert.match(tagged.refused!, /tagged template holds text outside ASCII/);
    // Outside the basic plane an identifier has no `\\uXXXX` spelling.
    const identifier = asciiChunk("const \u{1D44A} = 1; const result = \u{1D44A};");
    assert.isUndefined(identifier.code);
    assert.match(identifier.refused!, /does not parse/);
    // An untagged template inside a tagged one's expression is free to change its spelling.
    const nested = asciiChunk("const result = String.raw`a${`é`}b`;");
    assert.isUndefined(nested.refused);
    assert.strictEqual(run(nested.code!), JSON.stringify("aéb"));
  });

  it("refuses a release with a chunk left outside ASCII, unless the chunk is listed with its reason", () => {
    const lib = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-pack-ascii-"));
    try {
      NodeFS.writeFileSync(NodePath.join(lib, "server.mjs"), "export const ok = '\\u2026';\n");
      NodeFS.writeFileSync(NodePath.join(lib, "log-BKS_a_Nk.mjs"), "const a = 1;\nconst b = String.raw`’`;\n");
      NodeFS.writeFileSync(NodePath.join(lib, "notes.txt"), "’");
      const problems = nonAsciiChunks(lib, {});
      assert.strictEqual(problems.length, 1);
      assert.match(problems[0]!, /^log-BKS_a_Nk\.mjs:2 holds a character outside ASCII \(U\+2019\)/);
      assert.match(problems[0]!, /NON_ASCII_CHUNKS/);
      assert.deepStrictEqual(nonAsciiChunks(lib, { log: "a test" }), []);
    } finally {
      NodeFS.rmSync(lib, { recursive: true, force: true });
    }
  });
});

describe("install: the receipt", () => {
  it("installs into an empty or new folder and refuses one that is not an install", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-receipt-"));
    try {
      assert.isUndefined(readReceipt(NodePath.join(root, "new")));
      const busy = NodePath.join(root, "busy");
      NodeFS.mkdirSync(busy);
      NodeFS.writeFileSync(NodePath.join(busy, "notes.txt"), "mine");
      assert.throws(() => readReceipt(busy), /no Cupola receipt/);
      const foreign = NodePath.join(root, "foreign");
      NodeFS.mkdirSync(foreign);
      NodeFS.writeFileSync(NodePath.join(foreign, "install.json"), JSON.stringify({ owner: "someone-else", prefix: foreign, targets: {} }));
      assert.throws(() => readReceipt(foreign), /not a Cupola installation receipt/);
      const rust = NodePath.join(root, "rust");
      NodeFS.mkdirSync(rust);
      const receipt = { owner: "wonder-cli-v1", prefix: rust, binDir: "/b", platform: "linux", targets: { cupola: `${rust}/versions/0.8.0/cupola`, wonderd: `${rust}/versions/0.8.0/wonderd` } };
      NodeFS.writeFileSync(NodePath.join(rust, "install.json"), JSON.stringify(receipt));
      assert.deepStrictEqual(readReceipt(rust), receipt);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
