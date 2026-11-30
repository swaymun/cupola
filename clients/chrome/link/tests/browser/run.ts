// The headless Chromium run: bundles tests/browser/page.ts, serves it on
// 127.0.0.1 (a secure context, so WebCrypto and IndexedDB behave as in the
// extension), runs every shared case, then reloads the page to check the saved
// device key. Exits non-zero on any failure or when no case ran.
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const out = join(root, ".build/browser");
mkdirSync(out, { recursive: true });
const build = await Bun.build({ entrypoints: [join(import.meta.dir, "page.ts")], outdir: out, target: "browser", format: "esm" });
if (!build.success) {
  for (const log of build.logs) console.error(log);
  process.exit(1);
}
const html = `<!doctype html><meta charset="utf-8"><title>loading</title><script type="module" src="/page.js"></script>`;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response(html, { headers: { "content-type": "text/html" } });
    if (path === "/page.js") return new Response(Bun.file(join(out, "page.js")), { headers: { "content-type": "text/javascript" } });
    return new Response("not found", { status: 404 });
  },
});

const browser = await chromium.launch({ headless: true });
let failed = 0;
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(String(error)));
  const url = `http://127.0.0.1:${server.port}/`;
  await page.goto(url);
  await page.waitForFunction(() => document.title === "ready");
  console.log(`Chromium ${browser.version()} (Playwright headless), page ${url}`);
  console.log(`WebCrypto X25519: ${await page.evaluate(() => (globalThis as any).linkTests.x25519Support())}`);

  const results: { name: string; ok: boolean; error?: string; ms: number }[] = await page.evaluate(() => (globalThis as any).linkTests.runCases());
  for (const result of results) {
    console.log(`${result.ok ? "(pass)" : "(fail)"} ${result.name} [${result.ms.toFixed(1)}ms]`);
    if (!result.ok) console.log(result.error);
  }

  const saved = await page.evaluate(() => (globalThis as any).linkTests.saveKey());
  console.log(`saved device key before reload: x=${saved.jwk.x.slice(0, 8)}… secureContext=${saved.secureContext}`);
  await page.reload();
  await page.waitForFunction(() => document.title === "ready");
  const after = await page.evaluate((jwk) => (globalThis as any).linkTests.reloadedKey(jwk), saved.jwk);
  console.log(`after reload: ${JSON.stringify(after)}`);
  const reloadOk = saved.secureContext === true && after.sameJwk && after.sameAsLoadOrCreate && after.extractable === false &&
    after.exports.every((line: string) => !line.endsWith("EXPORTED")) && after.signatureVerifiesWithJwkFromBeforeReload &&
    after.signatureOverOtherBytesRefused;
  console.log(`${reloadOk ? "(pass)" : "(fail)"} browser: saved device key cannot be exported and signs again after a reload`);
  if (consoleErrors.length) console.log(`page errors: ${consoleErrors.join("\n")}`);

  const total = results.length + 1;
  failed = results.filter((result) => !result.ok).length + (reloadOk ? 0 : 1) + consoleErrors.length;
  console.log(`\n ${total - failed} pass\n ${failed} fail\nRan ${total} tests in Chromium ${browser.version()}`);
  if (results.length === 0) failed = 1;
  if (process.env.LINK_EVIDENCE) writeFileSync(process.env.LINK_EVIDENCE, JSON.stringify({ chromium: browser.version(), results, saved, after }, null, 2));
} finally {
  await browser.close();
  server.stop(true);
}
process.exit(failed ? 1 : 0);
