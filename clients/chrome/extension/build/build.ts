/**
 * Builds the unpacked extension into clients/chrome/dist/extension:
 *   node build/build.ts
 */
import { execFileSync } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { build } from "./licenses.ts"; // Vite's build, plus the licenses page's list

import { APP_PAGE, chromeDir, extensionDir, outDir, OWN_PAGES, SANDBOX_FILES, zipPath } from "./paths.ts";
import { checkExtensionOutput } from "./checkOutput.ts";
import { releaseVersion } from "./releaseVersion.ts";
import { DEVELOPMENT_VERSION_NAME } from "../src/app/developmentBuild.ts";

await build({ configFile: Path.join(extensionDir, "vite.config.ts") });
await build({ configFile: Path.join(extensionDir, "vite.worker.config.ts") });
await build({ configFile: Path.join(extensionDir, "vite.pages.config.ts") });
// Vite keeps each page's folder; the extension serves them at the top (pair.html, newtab.html).
// Their assets use absolute /assets/ addresses, so moving the HTML changes nothing else.
for (const { source, page } of OWN_PAGES) {
  FS.renameSync(Path.join(outDir, source), Path.join(outDir, page));
  FS.rmdirSync(Path.join(outDir, Path.dirname(source)));
}
// The manifest, at the host release's version when this is a release build (releaseVersion.ts);
// otherwise marked as a development build, which compares its version with no computer's
// (src/app/developmentBuild.ts).
const release = releaseVersion();
const manifest = JSON.parse(FS.readFileSync(Path.join(extensionDir, "manifest.json"), "utf8")) as Record<string, unknown>;
FS.writeFileSync(
  Path.join(outDir, "manifest.json"),
  `${JSON.stringify(release === undefined ? { ...manifest, version_name: DEVELOPMENT_VERSION_NAME } : { ...manifest, version: release }, null, 2)}\n`,
);
// The manifest sandbox page a page from the computer runs in (src/app/sandboxedFrames.ts): two small
// files, copied as written, so the packaged code is exactly what the store reviews.
for (const file of SANDBOX_FILES) FS.copyFileSync(Path.join(extensionDir, "sandbox", file), Path.join(outDir, file));
FS.mkdirSync(Path.join(outDir, "icons"), { recursive: true });
for (const icon of FS.readdirSync(Path.join(extensionDir, "icons")).filter((name) => name.endsWith(".png"))) {
  FS.copyFileSync(Path.join(extensionDir, "icons", icon), Path.join(outDir, "icons", icon));
}

const problems = checkExtensionOutput(outDir, APP_PAGE);
if (problems.length > 0) {
  for (const problem of problems) console.error(`extension output: ${problem}`);
  process.exit(1);
}
console.log(`Unpacked extension written to ${outDir} (${release === undefined ? `development build, version ${String(manifest["version"])}` : `version ${release}`})`);

// The same folder, zipped: fixed order and times so the same files give the same archive.
// Clamp times in a temp staging copy so dist/extension keeps real mtimes (rsync skips updated
// same-size files like index.html when every build rewrites mtime to the same constant).
FS.rmSync(zipPath, { force: true });
const staging = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-zip-"));
try {
  FS.cpSync(outDir, staging, { recursive: true });
  const files = (FS.readdirSync(staging, { recursive: true }) as Array<string>)
    .filter((name) => FS.statSync(Path.join(staging, name)).isFile())
    .map((name) => name.split(Path.sep).join("/"))
    .sort();
  for (const name of files) FS.utimesSync(Path.join(staging, name), 1_700_000_000, 1_700_000_000);
  execFileSync("zip", ["-X", "-q", zipPath, ...files], { cwd: staging });
} finally {
  FS.rmSync(staging, { recursive: true, force: true });
}
const digest = Crypto.createHash("sha256").update(FS.readFileSync(zipPath)).digest("hex");
console.log(`Zipped to ${zipPath}`);
console.log(`SHA-256 ${digest}  ${Path.relative(chromeDir, zipPath)}`);

