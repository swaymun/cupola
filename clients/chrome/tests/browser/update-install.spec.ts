/**
 * Install update from Settings with real Linux releases (scripts/release-t3-linux.sh): release A
 * installed with its own install.sh in a throwaway home (its own data folder, host key and port; no
 * service), set up and started with its own `cupola`, and a loopback release feed in the Rust host's
 * format offering release B. Nothing outside loopback, no public feed, no service.
 *
 *     CUPOLA_TEST_RELEASE_OLD=.local/release/t3-linux-2.0.6/cupola-2.0.6-linux-x64.tar.gz \
 *     CUPOLA_TEST_RELEASE_NEW=.local/release/t3-linux-2.0.7/cupola-2.0.7-linux-x64.tar.gz \
 *       bun run --cwd clients/chrome test:browser update-install.spec.ts
 *
 * Without both archives it is skipped (building two releases takes minutes); update.spec.ts runs in
 * every browser check and covers Install update's refusal on a host run from source.
 *
 * 1. The extension pairs with A (`cupola allow`); Settings → About shows A, B available, Install update
 *    and B's release notes.
 * 2. The feed's SHA-256 for B is wrong: Install update says why it did not finish; A keeps running.
 * 3. The feed is right: Install update downloads, checks and restarts Cupola on B; the extension
 *    reconnects by itself (no reload) and About says Updated, B, up to date. `cupola` and the host's
 *    supervisor run B. An extension built as release A (`WONDER_BUILD_VERSION=A bun run build`) is then
 *    the older one, and About says how Chrome updates it (versionSkew.tsx; for an unpacked one, where).
 *
 * Captures, the updater's log and progress, and the host's logs go to .local/evidence/W18-UI-UPDATE/.
 */
import { spawnSync } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Http from "node:http";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs, extensionDir } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import type { TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidence = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-UI-UPDATE");
const ui = Path.join(evidence, "ui");
const OLD = process.env.CUPOLA_TEST_RELEASE_OLD ?? "";
const NEW = process.env.CUPOLA_TEST_RELEASE_NEW ?? "";

/** `cupola-2.0.6-linux-x64.tar.gz` → `2.0.6`. */
const versionOf = (archive: string): string => Path.basename(archive, ".tar.gz").replace(/^cupola-/, "").replace(/-linux-[a-z0-9]+$/, "");
const folderOf = (archive: string): string => Path.basename(archive, ".tar.gz");

test.describe.configure({ mode: "serial" });
test.setTimeout(300_000);

let scratch: string;
let feedServer: Http.Server;
let feedDir: string;
let feedPort: number;
let hostPort: number;
let home: string;
let dataDir: string;
let context: BrowserContext;
let page: Page;
let profile: string;
const pageLog: Array<string> = [];
const outside: Array<string> = [];
const A = OLD === "" ? "" : versionOf(OLD);
const B = NEW === "" ? "" : versionOf(NEW);
const target = "linux-x86_64";

const env = () => ({ PATH: [Path.join(home, ".local/bin"), "/usr/bin", "/bin"].join(Path.delimiter), HOME: home, WONDER_DATA_DIR: dataDir, TMPDIR: OS.tmpdir() });

/** The installed release's own `cupola`, as the owner runs it in a terminal. */
function cupola(args: ReadonlyArray<string>) {
  return spawnSync(Path.join(home, ".local/bin/cupola"), [...args], { env: env(), encoding: "utf8", timeout: 120_000 });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as Net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Publishes `archive` as the stable release, with `sha256` (the archive's own unless a test breaks it) and notes. */
function publish(archive: string, sha256?: string) {
  const name = Path.basename(archive);
  FS.copyFileSync(archive, Path.join(feedDir, name));
  const sum = sha256 ?? Crypto.createHash("sha256").update(FS.readFileSync(archive)).digest("hex");
  const version = versionOf(archive);
  FS.mkdirSync(Path.join(feedDir, "notes"), { recursive: true });
  FS.writeFileSync(Path.join(feedDir, "notes", `${version}.html`), `<!doctype html><title>Cupola ${version}</title><h1>What's new in Cupola ${version}</h1>`);
  FS.writeFileSync(
    Path.join(feedDir, "stable.json"),
    JSON.stringify({ version, notes: `notes/${version}.html`, artifacts: { [target]: { url: name, sha256: sum } } }),
  );
}

const progressFile = () => Path.join(dataDir, "headless", "update-progress.json");
const keep = (name: string, text: string) => FS.writeFileSync(Path.join(evidence, name), text);

/** The host answers and its supervisor runs `version` (as acceptance/update.sh `up`). */
async function upOn(version: string): Promise<string> {
  const deadline = Date.now() + 90_000;
  let last = "";
  while (Date.now() < deadline) {
    const status = cupola(["status", "--json"]);
    last = status.stdout;
    try {
      const parsed = JSON.parse(status.stdout) as { supervisorPid?: number; host?: unknown };
      if (typeof parsed.supervisorPid === "number" && parsed.host) {
        const args = spawnSync("ps", ["-o", "args=", "-p", String(parsed.supervisorPid)], { encoding: "utf8" }).stdout.trim();
        if (args.includes(`/versions/${version}/`)) return `host up on ${version} (supervisor ${parsed.supervisorPid}): ${args}`;
      }
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`host not up on ${version}: ${last}`);
}

test.beforeAll(async () => {
  test.skip(!FS.existsSync(OLD) || !FS.existsSync(NEW), "set CUPOLA_TEST_RELEASE_OLD and CUPOLA_TEST_RELEASE_NEW to two Linux release archives (scripts/release-t3-linux.sh).");
  FS.mkdirSync(ui, { recursive: true });
  scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-update-install-"));
  home = Path.join(scratch, "home");
  dataDir = Path.join(scratch, "data");
  FS.mkdirSync(home, { recursive: true });
  feedDir = Path.join(scratch, "feed");
  FS.mkdirSync(feedDir, { recursive: true });
  feedServer = Http.createServer((request, response) => {
    const file = Path.join(feedDir, Path.normalize(decodeURIComponent((request.url ?? "/").split("?")[0]!)).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(feedDir) || !FS.existsSync(file) || FS.statSync(file).isDirectory()) return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": file.endsWith(".json") ? "application/json" : file.endsWith(".html") ? "text/html" : "application/gzip" });
    FS.createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
  feedPort = (feedServer.address() as Net.AddressInfo).port;
  publish(NEW);

  // A, installed by its own install.sh, following the loopback feed.
  const unpacked = spawnSync("tar", ["-xzf", OLD, "-C", scratch], { encoding: "utf8" });
  expect(unpacked.status, unpacked.stderr).toBe(0);
  const installed = spawnSync(Path.join(scratch, folderOf(OLD), "install.sh"), ["--no-service"], { env: env(), encoding: "utf8", timeout: 300_000 });
  keep("install.txt", `${installed.stdout}\n${installed.stderr}`);
  expect(installed.status, installed.stderr).toBe(0);
  const receiptPath = Path.join(home, ".local/share/cupola/install.json");
  const receipt = JSON.parse(FS.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
  FS.writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, feed: `http://127.0.0.1:${feedPort}/` }, null, 2)}\n`);
  hostPort = await freePort();
  const setup = cupola(["setup", "--tunnel", "none", "--origin", "https://update-install.example.ts.net", "--listen", `127.0.0.1:${hostPort}`, "--name", "Update test computer"]);
  expect(setup.status, `${setup.stdout}\n${setup.stderr}`).toBe(0);
  const started = cupola(["start"]);
  expect(started.status, started.stderr).toBe(0);
  keep("host-before.txt", await upOn(A));

  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-update-install-"));
  context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true, viewport: { width: 1360, height: 860 }, args: extensionArgs() });
  context.on("request", (request) => {
    const url = request.url();
    if (!/^(chrome-extension|data|blob|chrome|about|devtools):/.test(url)) outside.push(`${request.method()} ${url}`);
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${new Date().toISOString()} ${message.type()}: ${message.text()}`));
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  await page?.screenshot({ path: Path.join(ui, "install-failure.png") }).catch(() => {});
});

test.afterAll(async () => {
  if (scratch === undefined) return;
  keep("page-console.txt", pageLog.join("\n"));
  for (const name of ["update.log", "update-progress.json"]) {
    const file = Path.join(dataDir, "headless", name);
    if (FS.existsSync(file)) FS.copyFileSync(file, Path.join(evidence, name));
  }
  if (FS.existsSync(Path.join(dataDir, "logs"))) FS.cpSync(Path.join(dataDir, "logs"), Path.join(evidence, "host-logs"), { recursive: true });
  await context?.close();
  cupola(["stop"]);
  await new Promise((resolve) => feedServer?.close(resolve));
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  FS.rmSync(scratch, { recursive: true, force: true });
});

test("paired with release A: About shows A, B available, Install update and B's notes", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/pair.html`);
  // pairWithCommand needs only the port and the computer's `cupola`.
  await pairWithCommand(page, { port: hostPort, cli: cupola } as unknown as TsHost);

  await page.goto(`${origin}/index.html#/settings/about`);
  const status = page.getByTestId("cupola-update-status");
  await expect(status).toHaveAttribute("data-state", "available", { timeout: 30_000 });
  await expect(status).toContainText(`Cupola ${B} is available. Installing restarts Cupola on the computer; Cupola in Chrome reconnects by itself.`);
  await expect(page.getByText(`Version ${A}`, { exact: true })).toBeVisible();
  await expect(page.getByTestId("cupola-update-install")).toHaveText("Install update");
  const notes = page.getByTestId("cupola-update-notes");
  await expect(notes).toHaveText(`What's new in Cupola ${B}`);
  await expect(notes).toHaveAttribute("href", `http://127.0.0.1:${feedPort}/notes/${B}.html`);
  await page.locator("section#cupola-update").scrollIntoViewIfNeeded();
  await page.screenshot({ path: Path.join(ui, "before-available.png") });
  await page.locator("section#cupola-update").screenshot({ path: Path.join(ui, "before-available-section.png") });
});

test("a download whose SHA-256 is wrong: Install update says why it did not finish, and A keeps running", async () => {
  publish(NEW, "0".repeat(64));
  await page.getByTestId("cupola-update-install").click();
  const progress = page.getByTestId("cupola-update-progress");
  await expect(progress).toHaveAttribute("data-step", "failed", { timeout: 120_000 });
  await expect(progress).toHaveText(
    "The update didn't finish. The download did not match its published SHA-256, so nothing changed. Retry later; if it keeps happening, the release is damaged.",
  );
  await expect(page.getByTestId("cupola-update-install")).toHaveText("Try again");
  await page.locator("section#cupola-update").screenshot({ path: Path.join(ui, "failed-download-section.png") });
  await page.screenshot({ path: Path.join(ui, "failed-download.png") });
  keep("failed-download-progress.json", FS.readFileSync(progressFile(), "utf8"));
  keep("host-after-failed-download.txt", await upOn(A));
});

test("Install update: the computer restarts on B and Cupola in Chrome reconnects by itself", async () => {
  publish(NEW);
  const seen: Array<string> = [];
  const steps = new Set<string>();
  const started = Date.now();
  const progressNow = page.getByTestId("cupola-update-progress");
  let shot: Promise<void> = Promise.resolve();
  // From the click on, the page reports each step it shows as it shows it (no polling); each new one is captured.
  await page.exposeFunction("__cupolaUpdateStepSeen", (step: string, state: string, text: string) => {
    const key = `${step}/${state}`;
    if (steps.has(key)) return;
    steps.add(key);
    seen.push(`${((Date.now() - started) / 1000).toFixed(1)}s step=${step} state=${state} ${step === "none" ? "" : text}`);
    // One capture at a time, named by the step the page shows as it is taken (it may have moved on).
    const index = steps.size;
    shot = shot.then(async () => {
      const showing = (await progressNow.evaluateAll((nodes) => nodes[0]?.getAttribute("data-step") ?? null)) ?? "none";
      await page.locator("section#cupola-update").screenshot({ path: Path.join(ui, `during-${index}-${showing}.png`) }).catch(() => {});
    });
  });
  await page.evaluate(() => {
    const report = () => {
      const progress = document.querySelector('[data-testid="cupola-update-progress"]');
      const status = document.querySelector('[data-testid="cupola-update-status"]');
      const seen = (window as unknown as { __cupolaUpdateStepSeen: (step: string, state: string, text: string) => void }).__cupolaUpdateStepSeen;
      seen(progress?.getAttribute("data-step") ?? "none", status?.getAttribute("data-state") ?? "?", (progress as HTMLElement | null)?.innerText ?? "");
    };
    new MutationObserver(report).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-step", "data-state"] });
  });
  await page.getByTestId("cupola-update-install").click();
  const status = page.getByTestId("cupola-update-status");
  // Until the computer says it is up to date on B.
  await expect(status).toHaveAttribute("data-state", "current", { timeout: 180_000 }).catch((error: unknown) => {
    throw new Error(`no update in 180 s:\n${seen.join("\n")}`, { cause: error });
  });
  await shot;
  keep("install-steps.txt", seen.join("\n"));
  await expect(status).toHaveText(`Updated from Cupola ${A}. Cupola ${B} is up to date.`);
  await expect(page.getByText(`Version ${B}`, { exact: true })).toBeVisible();
  await expect(page.getByTestId("cupola-update-install")).toHaveCount(0);
  // The extension came back by itself: the page was never reloaded, and Connections says connected.
  await page.locator("section#cupola-update").scrollIntoViewIfNeeded();
  await page.screenshot({ path: Path.join(ui, "after-updated.png") });
  await page.locator("section#cupola-update").screenshot({ path: Path.join(ui, "after-updated-section.png") });
  keep("host-after.txt", await upOn(B));
  const version = cupola(["--version", "--json"]);
  expect(JSON.parse(version.stdout).version).toBe(B);
  keep("cupola-version-after.json", version.stdout);
  const pair = await page.evaluate(() => chrome.runtime.sendMessage({ t: "cupola.pair.status" }) as Promise<{ state: string; connection?: string }>);
  expect(pair).toMatchObject({ state: "connected", connection: "connected" });
  keep("pair-status-after.json", JSON.stringify(pair, null, 2));
  expect(seen.some((line) => / step=(downloading|verifying|restarting|away) /.test(line))).toBe(true);

  // An extension built as release A is now older than the computer: About says how Chrome updates it.
  const manifest = JSON.parse(FS.readFileSync(Path.join(extensionDir, "manifest.json"), "utf8")) as { version: string; version_name?: string };
  if (manifest.version === A && manifest.version_name === undefined) {
    const skew = page.getByTestId("cupola-skew-notice");
    await expect(skew).toHaveAttribute("data-kind", "chrome-older", { timeout: 30_000 });
    await expect(skew).toContainText("Update Cupola in Chrome");
    await expect(skew).toContainText(`This computer runs Cupola ${B} and Chrome has Cupola ${A}.`);
    // Loaded unpacked, as every test browser is: Chrome cannot update it, and the notice says where to.
    await expect(skew).toContainText("Chrome cannot update a Cupola for Chrome loaded from a folder.");
    await page.locator("section#cupola-update").screenshot({ path: Path.join(ui, "after-extension-older-section.png") });
  } else {
    keep("extension-build.txt", `extension ${manifest.version}${manifest.version_name === undefined ? "" : ` (${manifest.version_name})`}: no version notice checked`);
  }
});

test("the browser asked nothing outside loopback", async () => {
  expect(outside.filter((url) => !/^\w+ https?:\/\/(127\.0\.0\.1|localhost|[a-z0-9-]+\.cupola\.invalid)[:/]/.test(url))).toEqual([]);
});
