/**
 * Cupola's own updates in T3's app: a throwaway Cupola host (tsHost.ts) whose release feed is a
 * loopback folder offering a newer Cupola. After pairing, the sidebar's update pill names it and
 * its popover offers Install update; Settings → About shows the computer's Cupola version and the
 * newer one, with the command for a terminal one click away. Install update on this host (run from
 * source, so `cupola update` cannot replace it) says why in the updater's own words. The browser
 * asks nothing outside loopback (the computer reads the feed). An install that restarts the host on
 * a new release is update-install.spec.ts, with real releases.
 *
 * Captures go to .local/evidence/CUPOLA-UPDATER/ui/.
 */
import * as FS from "node:fs";
import * as Http from "node:http";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { asThisRelease, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/CUPOLA-UPDATER/ui");
const NEWER = "99.0.0";
const reliabilityEvidence = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RELIABILITY/ui");

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let feed: Http.Server;
const feedAsked: Array<string> = [];
let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
const outside: Array<string> = [];
const pageLog: Array<string> = [];

const capture = (name: string) => page.screenshot({ path: Path.join(evidenceDir, name) });

/** One T3 call from the app page over its own link socket (as t3-host.spec.ts sets up its host). */
async function t3Call<T>(tag: string, payload: unknown): Promise<T> {
  return page.evaluate(
    ({ tag, payload }) =>
      new Promise<unknown>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error(`${tag}: no answer in 30 s`)), 30_000);
        socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })));
        socket.addEventListener("message", (event: MessageEvent) => {
          const frame = JSON.parse(String(event.data)) as { _tag: string; requestId?: string; exit?: { _tag: string; value?: unknown } };
          if (frame._tag !== "Exit" || frame.requestId !== "1") return;
          clearTimeout(timer);
          socket.close();
          if (frame.exit?._tag === "Success") resolve(frame.exit.value);
          else reject(new Error(`${tag} failed: ${JSON.stringify(frame).slice(0, 600)}`));
        });
      }),
    { tag, payload },
  ) as Promise<T>;
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  // The feed in the Rust host's format: stable.json names the newest release.
  feed = Http.createServer((request, response) => {
    feedAsked.push(request.url ?? "");
    if (request.url !== "/stable.json") return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ version: NEWER, artifacts: { "linux-x86_64": { url: `cupola-${NEWER}-linux-x64.tar.gz`, sha256: "0".repeat(64) } } }));
  });
  await new Promise<void>((resolve) => feed.listen(0, "127.0.0.1", resolve));
  const { port } = feed.address() as { port: number };
  // Started as the release this extension build is, so only the feed's newer release speaks (no version skew).
  host = await startTsHost({ env: { CUPOLA_UPDATE_URL: `http://127.0.0.1:${port}/`, ...asThisRelease() } });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-update-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  context.on("request", (request) => {
    const url = request.url();
    if (!/^(chrome-extension|data|blob|chrome|about|devtools):/.test(url)) outside.push(`${request.method()} ${url}`);
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  await page?.screenshot({ path: Path.join(evidenceDir, "failure.png") }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  await new Promise((resolve) => feed?.close(resolve));
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("the computer names its Cupola version and the newer release its feed offers", async () => {
  const entry = await host.api<{ version: string; latestVersion: string; available: boolean; command: string }>("GET", "/api/v1/host/update");
  // It can install the update itself (Install update), names no notes (this feed has none), and no update has run.
  expect(entry).toEqual({ version: entry.version, latestVersion: NEWER, available: true, command: "cupola update", notes: null, canInstall: true, progress: null });
  expect(entry.version).toMatch(/^\d+\.\d+\.\d+/);
});

test("pair, then the sidebar's update pill shows Cupola's update and the command to run", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/pair.html`);
  await pairWithCommand(page, host);

  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveTitle("Cupola");
  // A Project, so the app opens to its chats and sidebar rather than the first-run welcome page.
  await t3Call("projects.createNew", { name: "update-project" });
  await page.reload();
  await expect(page.getByText("update-project").first()).toBeVisible({ timeout: 30_000 });
  const pill = page.getByTestId("cupola-update-pill");
  await expect(pill).toBeVisible({ timeout: 30_000 });
  await expect(pill).toHaveAccessibleName(`Cupola ${NEWER} is available`);
  await capture("pill.png");

  await pill.click();
  const popover = page.getByTestId("cupola-update-popover");
  await expect(popover).toContainText(`Cupola ${NEWER} is available`);
  await expect(popover).toContainText(/This computer runs Cupola \d+\.\d+\.\d+\. Installing restarts Cupola there; Cupola in Chrome reconnects by itself\./);
  await expect(popover.getByTestId("cupola-update-install")).toHaveText("Install update");
  // The command for a terminal is one click away.
  await popover.getByTestId("cupola-update-terminal").locator("summary").click();
  await expect(popover.getByTestId("cupola-update-command")).toHaveText("cupola update");
  await popover.getByTestId("cupola-update-copy").click();
  // "Copied" shows only once the clipboard took the command.
  await expect(popover.getByTestId("cupola-update-copy")).toHaveText("Copied");
  await capture("pill-popover.png");
  await page.keyboard.press("Escape");
});

test("Settings → About → Updates shows the computer's Cupola and its update", async () => {
  await page.goto(`${origin}/index.html#/settings/about`);
  const status = page.getByTestId("cupola-update-status");
  await expect(status).toHaveAttribute("data-state", "available", { timeout: 30_000 });
  await expect(status).toContainText(`Cupola ${NEWER} is available`);
  await expect(page.getByText("Updates", { exact: true })).toBeVisible();
  await expect(page.getByTestId("cupola-update-install")).toHaveText("Install update");
  await page.getByTestId("cupola-update-terminal").locator("summary").click();
  await expect(page.getByTestId("cupola-update-command")).toHaveText("cupola update");
  await page.getByText("Updates", { exact: true }).scrollIntoViewIfNeeded();
  await capture("settings-about.png");

  // About's own actions work: Copy takes the command, and Check again asks the computer again.
  await page.getByTestId("cupola-update-copy").click();
  await expect(page.getByTestId("cupola-update-copy")).toHaveText("Copied");
  await page.getByTestId("cupola-update-check").click();
  await expect(page.getByTestId("cupola-update-check")).toHaveText("Check again", { timeout: 15_000 });
  await expect(status).toHaveAttribute("data-state", "available");
  FS.mkdirSync(reliabilityEvidence, { recursive: true });
  await page.screenshot({ path: Path.join(reliabilityEvidence, "about-update-available.png") });
});

test("Install update on a computer that runs Cupola from source: the updater's own reason, and Try again", async () => {
  await page.goto(`${origin}/index.html#/settings/about`);
  const install = page.getByTestId("cupola-update-install");
  await expect(install).toHaveText("Install update", { timeout: 30_000 });
  await install.click();
  const progress = page.getByTestId("cupola-update-progress");
  // `cupola update` itself refused: this computer's Cupola is a source checkout, not an installed release.
  await expect(progress).toHaveAttribute("data-step", "failed", { timeout: 60_000 });
  await expect(progress).toContainText("The update didn't finish. This Cupola was not installed from a release");
  await expect(progress).toHaveAttribute("role", "alert");
  await expect(install).toHaveText("Try again");
  await expect(install).toBeEnabled();
  await page.getByText("Updates", { exact: true }).scrollIntoViewIfNeeded();
  await capture("settings-install-refused.png");
});

test("the computer read the feed; the browser asked nothing outside loopback", async () => {
  // The updater Install update started refused before it read the feed.
  expect(feedAsked).toEqual(["/stable.json"]);
  // Link addresses (`*.cupola.invalid`) never resolve: the worker answers them over the sealed channel.
  expect(outside.filter((url) => !/^\w+ https?:\/\/(127\.0\.0\.1|localhost|[a-z0-9-]+\.cupola\.invalid)[:/]/.test(url))).toEqual([]);
});
