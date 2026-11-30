/**
 * Writes the Chrome Web Store upload from the built extension (run `node build/build.ts` first):
 *   node build/store.ts   ->  .local/release/chrome-store/cupola-<version>.zip and its SHA-256
 * The manifest's `key` is removed (the Store refuses it); everything else is the build, unchanged.
 * The build must be a release build: WONDER_BUILD_VERSION set, and the built manifest at that version.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

import { outDir } from "./paths.ts";
import { releaseVersion } from "./releaseVersion.ts";
import { packageForStore, storeReleaseDir, storeZipProblems } from "./storePackage.ts";

if (!FS.existsSync(Path.join(outDir, "manifest.json"))) {
  console.error(`No built extension at ${outDir}; run \`bun run build\` first.`);
  process.exit(1);
}
// The Store item must carry the version of the host it ships with (releaseVersion.ts): a zip at the
// source placeholder would tell every released computer that Cupola in Chrome is out of date.
const built = (JSON.parse(FS.readFileSync(Path.join(outDir, "manifest.json"), "utf8")) as { version?: unknown }).version;
const release = releaseVersion();
if (release === undefined || built !== release) {
  console.error(
    release === undefined
      ? `The Store zip needs the host release's version: WONDER_BUILD_VERSION=<version> bash clients/chrome/scripts/store-build.sh (the build is at ${String(built)}).`
      : `The built extension is at ${String(built)}, not WONDER_BUILD_VERSION ${release}: build again with WONDER_BUILD_VERSION set (store-build.sh without --no-build).`,
  );
  process.exit(1);
}
const result = packageForStore(outDir, storeReleaseDir);
const problems = storeZipProblems(result.zipPath, outDir);
if (problems.length > 0) {
  for (const problem of problems) console.error(`store zip: ${problem}`);
  process.exit(1);
}
FS.writeFileSync(`${result.zipPath}.sha256`, `${result.sha256}  ${Path.basename(result.zipPath)}\n`);
console.log(`Store zip: ${result.zipPath} (version ${result.version}, ${result.files.length} files, no "key")`);
console.log(`SHA-256 ${result.sha256}  ${Path.basename(result.zipPath)}`);
