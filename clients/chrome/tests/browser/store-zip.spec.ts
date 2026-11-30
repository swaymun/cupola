/**
 * The Chrome Web Store upload (extension/build/storePackage.ts) loads as an unpacked extension.
 *
 * By default the built extension (dist/extension) is packaged into a temporary folder; with
 * CUPOLA_STORE_ZIP set (clients/chrome/scripts/store-build.sh sets it) that exact zip is checked.
 * The zip must hold the build byte for byte except manifest.json, which loses only "key". Without a
 * key Chrome gives the unpacked copy an ID from its folder, not Cupola's development ID: the Store
 * assigns the real one (distribution/chrome-store/ID-PLAN.md). The pairing page must then render
 * with no errors, no blocked script and no request beyond its first-run check on this computer.
 */
import { execFileSync } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { expect, test } from "@playwright/test";

import { packageForStore, storeZipProblems } from "../../extension/build/storePackage.ts";
import { EXTENSION_ID, extensionDir, launchWithExtension, watchProblems, type LoadedExtension } from "./extension.ts";

let loaded: LoadedExtension | undefined;
const scratch: Array<string> = [];

test.afterEach(async () => {
  await loaded?.close();
  loaded = undefined;
  for (const dir of scratch.splice(0)) FS.rmSync(dir, { recursive: true, force: true });
});

test("the Store zip has no key, is otherwise the build, and loads unpacked in Chromium", async () => {
  const given = process.env["CUPOLA_STORE_ZIP"];
  let zipPath: string;
  if (given !== undefined && given !== "") {
    zipPath = Path.resolve(given);
  } else {
    const out = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-store-zip-"));
    scratch.push(out);
    zipPath = packageForStore(extensionDir, out).zipPath;
  }
  expect(storeZipProblems(zipPath, extensionDir)).toEqual([]);

  const unpacked = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-store-unpacked-"));
  scratch.push(unpacked);
  execFileSync("unzip", ["-q", zipPath, "-d", unpacked]);
  const manifest = JSON.parse(FS.readFileSync(Path.join(unpacked, "manifest.json"), "utf8")) as Record<string, unknown>;
  expect(Object.keys(manifest)).not.toContain("key");

  loaded = await launchWithExtension(unpacked);
  const { extensionId, worker } = loaded;
  expect(extensionId).toMatch(/^[a-p]{32}$/);
  expect(extensionId).not.toBe(EXTENSION_ID);
  const running = (await worker.evaluate(() => chrome.runtime.getManifest())) as unknown as Record<string, unknown>;
  expect(running["version"]).toBe(manifest["version"]);
  expect(Object.keys(running)).not.toContain("key");

  const page = await loaded.context.newPage();
  const problems = await watchProblems(page, worker, { firstRunHost: "http://127.0.0.1:3777" });
  await page.goto(`chrome-extension://${extensionId}/pair.html`);
  await expect(page.getByRole("heading", { name: "Cupola needs Cupola Host on this computer" })).toBeVisible();
  await page.goto(`chrome-extension://${extensionId}/newtab.html`);
  await expect(page.locator("body")).not.toBeEmpty();
  expect(problems).toEqual([]);
  console.log(`store zip ${zipPath} loaded unpacked as ${extensionId} (version ${String(manifest["version"])})`);
});
