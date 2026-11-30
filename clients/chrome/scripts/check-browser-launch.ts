#!/usr/bin/env bun
/**
 * Fails when a browser test could reach the Cupola that runs on this computer (port 3777).
 *
 *   bun scripts/check-browser-launch.ts
 *
 * Every Chromium a test under tests/ starts must carry tests/browser/extension.ts's host rule:
 * `extensionArgs(dir)` when it loads the unpacked extension, or `NO_LIVE_HOST` (`noLiveHost()`)
 * among its own arguments. Without it the pairing page asks 127.0.0.1:3777 first, and a computer that runs
 * Cupola shows its owner an "Allow" alert and pairs the test's throwaway profile.
 *
 * Limits: this reads the test files; it does not start a browser. clients/chrome/link and
 * clients/chrome/drive start Chromium without Cupola's extension and are not read.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

const root = Path.resolve(import.meta.dirname, "..");
const helper = "tests/browser/extension.ts";
const files = [...new Bun.Glob("tests/**/*.ts").scanSync({ cwd: root })].sort();
const problems: Array<string> = [];
for (const file of files) {
  const text = FS.readFileSync(Path.join(root, file), "utf8");
  if (file !== helper && /`--(load-extension|disable-extensions-except)=/.test(text)) {
    problems.push(`${file}: names --load-extension itself; pass \`args: extensionArgs(dir)\` from ${helper}`);
  }
  // One launch's options: from the call to the line that closes it.
  for (const launch of text.matchAll(/\.launch(?:PersistentContext)?\([\s\S]*?\n\s*\}\);/g)) {
    if (/extensionArgs\(|NO_LIVE_HOST|noLiveHost\(/.test(launch[0])) continue;
    const line = text.slice(0, launch.index).split("\n").length;
    problems.push(`${file}:${line}: starts Chromium without the host rule; use \`args: extensionArgs(dir)\`, or add NO_LIVE_HOST to its args (${helper})`);
  }
}
if (problems.length > 0) {
  console.error(`check-browser-launch: ${problems.length} browser launch(es) could reach port 3777 on this computer:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`check-browser-launch: ${files.length} test files, every Chromium launch carries the host rule`);
