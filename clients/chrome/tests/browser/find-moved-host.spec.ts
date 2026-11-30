/**
 * Cupola moves to another port and the browser finds it, and a Start Cupola that brings nothing up
 * says what Cupola on this computer knows (W18-CHROME-FIND-MOVED-HOST; the owner's audit: a host
 * moved off its port was not found, and 30 s after Start Cupola the notice said "isn't installed"
 * even when it was).
 *
 * Cupola on this computer registers with Chrome as a native messaging host (`cupola setup` and every
 * host start; clients/t3/cupola/cli/src/chromeNative.ts), and the worker asks it where each Cupola
 * here listens (worker/host/native.ts). Here the real CLI sets up a throwaway Cupola folder in a
 * throwaway home, and its manifest is copied into the throwaway Chrome profile's own
 * `NativeMessagingHosts` folder, where Chromium looks for this profile. Chrome itself starts the
 * launcher the CLI wrote.
 *
 * 1. Paired at one port, the computer's `--listen` moves to another (`cupola setup --listen`), and the
 *    same computer (its data, its host key) starts there: the worker finds it with no clicks and the
 *    pairing's address moves. The default port answers nothing in this browser (extension.ts
 *    `noLiveHost`), so only the native answer can lead there.
 * 2. That computer stops: Cupola is installed and stopped. After Start Cupola and its 30 s wait the
 *    notice says it did not start and how to start it, not "isn't installed".
 * (With nothing registered, Chrome finds no host and the notice says "isn't installed":
 * computer-away.spec.ts.)
 *
 * Captures and timings go to .local/evidence/W18-CHROME-FIND-MOVED-HOST/ui/.
 */
import { spawnSync } from "node:child_process";
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { LINK_STATE_REQUEST, type LinkStateReport } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs, extensionDir } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, startTsHost, t3Dir, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-FIND-MOVED-HOST/ui");
/** The extension under test: the built one, or another build (`CUPOLA_TEST_EXTENSION_DIR`, for a before capture of an older build). */
const testedExtension = process.env.CUPOLA_TEST_EXTENSION_DIR || extensionDir;
const CLI = Path.join(t3Dir, "cupola/cli/src/main.ts");
/** clients/t3/cupola/cli/src/chromeNative.ts CHROME_NATIVE_HOST. */
const NATIVE_HOST = "com.saimun.cupola";
/** app/reconnect.tsx NOT_STARTED, NOT_INSTALLED and START_WAIT_MS. */
const NOT_STARTED = "Cupola is installed but didn't start. Run cupola start in a terminal on this computer.";
const NOT_INSTALLED = "Cupola isn't installed on this computer.";
const START_WAIT_MS = 30_000;
/** The moved computer is connected again within this long of answering, with no clicks. */
const FOUND_WITHIN_MS = 15_000;

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let context: BrowserContext;
let page: Page;
let profile: string;
let scratch: string;
/** The paired computer's own folders: started again with them it is the same computer. */
let own: { home: string; baseDir: string; dataDir: string };
/** Cupola's settings on this computer as its CLI keeps them, in a home of their own. */
let cupola: { home: string; data: string };
let firstPort: number;
let movedPort: number;
const hosts = new Set<TsHost>();

const log = (line: string) => {
  console.log(line);
  FS.appendFileSync(Path.join(evidenceDir, "find-moved-host.log"), `${new Date().toISOString()} ${line}\n`);
};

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

/** The real `cupola` on this computer's settings folder (never the person's own: a throwaway home and folder). */
function cli(args: ReadonlyArray<string>): string {
  const run = spawnSync(hostNode(), [CLI, ...args], {
    env: {
      PATH: [Path.dirname(hostNode()), "/usr/bin", "/bin"].join(Path.delimiter),
      HOME: cupola.home,
      XDG_CONFIG_HOME: Path.join(cupola.home, ".config"),
      CUPOLA_DATA_DIR: cupola.data,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(run.status, `cupola ${args.join(" ")}:\n${run.stdout}\n${run.stderr}`).toBe(0);
  return run.stdout;
}

/** The manifest `cupola setup` wrote for Google Chrome (Linux, or a Mac). */
function registeredManifest(): string {
  const candidates = [
    Path.join(cupola.home, ".config", "google-chrome", "NativeMessagingHosts", `${NATIVE_HOST}.json`),
    Path.join(cupola.home, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts", `${NATIVE_HOST}.json`),
  ];
  const found = candidates.find((path) => FS.existsSync(path));
  expect(found, `cupola setup registered no native messaging host: ${candidates.join(", ")}`).toBeDefined();
  return found!;
}

async function start(options: Parameters<typeof startTsHost>[0]): Promise<TsHost> {
  const host = await startTsHost({ hostName: "Test computer", ...options });
  hosts.add(host);
  return host;
}
async function stop(host: TsHost): Promise<void> {
  hosts.delete(host);
  await host.stop();
}

const linkState = (): Promise<LinkStateReport> =>
  page.evaluate((message) => chrome.runtime.sendMessage(message) as Promise<LinkStateReport>, LINK_STATE_REQUEST);
const savedAddress = (): Promise<string | undefined> =>
  page.evaluate(async () => ((await chrome.storage.local.get("cupolaPairing")).cupolaPairing as { address?: string } | undefined)?.address);

async function phase(want: LinkStateReport["phase"], timeout: number): Promise<number> {
  const began = Date.now();
  await expect.poll(async () => (await linkState()).phase, { timeout, intervals: [250] }).toBe(want);
  return Date.now() - began;
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  FS.rmSync(Path.join(evidenceDir, "find-moved-host.log"), { force: true });
  scratch = FS.realpathSync(FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-moved-")));
  own = { home: Path.join(scratch, "home"), baseDir: Path.join(scratch, "base"), dataDir: Path.join(scratch, "cupola-data") };
  for (const dir of Object.values(own)) FS.mkdirSync(dir, { recursive: true });
  cupola = { home: Path.join(scratch, "cupola-home"), data: Path.join(scratch, "cupola-settings") };
  FS.mkdirSync(cupola.home, { recursive: true });
  firstPort = await freePort();
  movedPort = await freePort();
  while (movedPort === firstPort) movedPort = await freePort();

  // Cupola installed on this computer, listening on its first port.
  cli(["setup", "--listen", `127.0.0.1:${firstPort}`, "--tunnel", "none", "--origin", "https://test-computer.example.ts.net"]);
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-moved-profile-"));
  const manifest = registeredManifest();
  FS.mkdirSync(Path.join(profile, "NativeMessagingHosts"), { recursive: true });
  FS.copyFileSync(manifest, Path.join(profile, "NativeMessagingHosts", `${NATIVE_HOST}.json`));
  log(`cupola setup registered ${manifest}: ${FS.readFileSync(manifest, "utf8").replace(/\s+/g, " ")}`);

  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1200, height: 760 },
    // No stand-in for the default port: 127.0.0.1:3777 answers nothing in this browser.
    args: extensionArgs(testedExtension),
  });
  page = await context.newPage();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 2000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `find-moved-host-failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
  for (const host of hosts) console.log(`host ${host.port} output:\n${host.output().slice(-3000)}`);
});

test.afterAll(async () => {
  await context?.close();
  for (const host of [...hosts]) await stop(host);
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (scratch) FS.rmSync(scratch, { recursive: true, force: true });
});

test("Cupola's --listen moves to another port: the browser finds the same computer there with no clicks", async () => {
  const first = await start({ ...own, port: firstPort });
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, first);
  expect(await savedAddress()).toBe(`http://127.0.0.1:${firstPort}`);
  log(`paired with the computer on 127.0.0.1:${firstPort}`);

  // The owner moves Cupola: its settings name the new port, and the host comes back there.
  cli(["setup", "--listen", `127.0.0.1:${movedPort}`]);
  await stop(first);
  await phase("reconnecting", 30_000);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "reconnecting", { timeout: 20_000 });
  await page.screenshot({ path: Path.join(evidenceDir, "moved-before-reconnecting-pair.png") });
  log(`computer stopped on ${firstPort}; its settings now name 127.0.0.1:${movedPort}`);

  await start({ ...own, port: movedPort });
  const found = await phase("connected", 60_000);
  log(`connected ${found} ms after the same computer answered on 127.0.0.1:${movedPort} (limit ${FOUND_WITHIN_MS} ms)`);
  expect(found).toBeLessThan(FOUND_WITHIN_MS);
  expect(await savedAddress()).toBe(`http://127.0.0.1:${movedPort}`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 20_000 });
  await expect(page.getByText("Connected to Test computer.")).toBeVisible();
  await page.screenshot({ path: Path.join(evidenceDir, "moved-after-connected-pair.png") });
  const newTab = await context.newPage();
  await newTab.goto("chrome://newtab/");
  await expect(newTab.getByTestId("newtab-field")).toBeVisible();
  await expect(newTab.getByTestId("reconnect-banner")).toHaveCount(0, { timeout: 20_000 });
  await newTab.screenshot({ path: Path.join(evidenceDir, "moved-after-connected-newtab.png") });
  await newTab.close();
  log(`pairing address now ${await savedAddress()}`);
});

test("Cupola installed and stopped: after Start Cupola the notice says it didn't start, not that it isn't installed", async () => {
  test.setTimeout(START_WAIT_MS + 120_000);
  await stop([...hosts][0]!);
  await phase("reconnecting", 30_000);
  const tab = await context.newPage();
  await tab.goto("chrome://newtab/");
  const start = tab.getByTestId("reconnect-start");
  await expect(start).toHaveText("Start Cupola", { timeout: 30_000 });
  await tab.screenshot({ path: Path.join(evidenceDir, "stopped-not-running-newtab.png") });
  await start.click();
  const clicked = Date.now();
  // Nothing handles cupola:// in this browser: the page stays and waits for the computer.
  await expect(start).toHaveText("Starting…");
  const banner = tab.getByTestId("reconnect-banner");
  await expect(banner).not.toHaveText("Starting Cupola on this computer…", { timeout: START_WAIT_MS + 20_000 });
  log(`notice after Start Cupola (${Date.now() - clicked} ms): "${await banner.innerText()}"`);
  await tab.screenshot({ path: Path.join(evidenceDir, "stopped-after-wait-newtab.png") });
  await expect(banner).not.toHaveText(NOT_INSTALLED);
  await expect(banner).toHaveText(NOT_STARTED);
  await expect(banner).toHaveAttribute("data-kind", "notStarted");
  await expect(tab.getByTestId("reconnect-install")).toHaveCount(0);
  // Start Cupola again is the one action; it waits again.
  await expect(tab.getByTestId("reconnect-start")).toHaveText("Start Cupola");
  await expect(tab.getByTestId("reconnect-start")).toHaveAttribute("href", "cupola://start");
  await tab.close();

  // The pairing page says the same.
  await page.goto(`${origin}/pair.html`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "reconnecting", { timeout: 20_000 });
  await page.getByTestId("reconnect-start").click();
  await expect(page.getByTestId("pair-connection-reason")).toHaveText(NOT_STARTED, { timeout: START_WAIT_MS + 20_000 });
  await page.screenshot({ path: Path.join(evidenceDir, "stopped-after-wait-pair.png") });
});
