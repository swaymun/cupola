/**
 * Cupola on the computer stops while this browser stays paired (a throwaway host, tsHost.ts, stopped
 * by the test). Opening Cupola then must not end in an error page: a new app tab starts from the
 * computer's last descriptor and sign-in answer (worker/host/sideChannels.ts) and shows the
 * computer as not running, with one action (Start Cupola, reconnect.tsx) in place of T3's "is
 * reconnecting"; the new tab page says why no chat can start, with the same action; and the pairing
 * page says the computer is reconnecting. A Start Cupola that brings nothing up, with no Cupola
 * registered with this browser (Chrome finds no native messaging host, worker/host/native.ts), turns
 * into "Cupola isn't installed on this computer" with the install page; installed and stopped is
 * find-moved-host.spec.ts.
 *
 * Not covered: the computer coming back (the throwaway host cannot be started again with the same
 * identity and port).
 *
 * Captures go to .local/evidence/W18-CHROME-RECONNECT-REASON/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RECONNECT-REASON/ui");
/** host/connection.ts NOT_RUNNING, and reconnect.tsx NOT_INSTALLED and START_WAIT_MS. */
const NOT_ANSWERING = "Cupola isn't running on this computer.";
const NOT_INSTALLED = "Cupola isn't installed on this computer.";
const START_WAIT_MS = 30_000;

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-away-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  page = await context.newPage();
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  // The app has been open once, as on any day before this one: the worker kept the computer's answers.
  await page.goto(`${origin}/index.html`);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error("projects.createNew: no answer in 30 s")), 30_000);
        socket.addEventListener("open", () =>
          socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "projects.createNew", payload: { name: "notes-project" }, headers: [] })),
        );
        socket.addEventListener("message", (event: MessageEvent) => {
          const frame = JSON.parse(String(event.data)) as { _tag: string; requestId?: string; exit?: { _tag: string } };
          if (frame._tag !== "Exit" || frame.requestId !== "1") return;
          clearTimeout(timer);
          socket.close();
          if (frame.exit?._tag === "Success") resolve();
          else reject(new Error(`projects.createNew failed: ${JSON.stringify(frame).slice(0, 600)}`));
        });
      }),
  );
  await page.reload();
  await expect(page.getByText("notes-project").first()).toBeVisible({ timeout: 30_000 });
  // A tab opened without the computer shows T3's own saved copy of the Projects, which T3's app
  // writes to IndexedDB after it shows them. On T3 Code v0.1.12 that write lands a few seconds after
  // a first load (measured: stopping the host at once lost it in 4 of 7 runs; v0.1.11 lost none in 5).
  await expect.poll(() => page.evaluate(savedShell), { timeout: 30_000, intervals: [500] }).toContain("notes-project");
  await host.stop();
  // The worker notices the closed connection.
  await page.goto(`${origin}/pair.html`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "reconnecting", { timeout: 60_000 });
});

/** In the page: what T3's app saved of the computer's shell (storage.ts: database, `shell` store), as text. */
const savedShell = (): Promise<string> =>
  new Promise((resolve) => {
    const opening = indexedDB.open("t3code:connection-runtime");
    opening.addEventListener("error", () => resolve(""));
    opening.addEventListener("success", () => {
      const database = opening.result;
      if (!database.objectStoreNames.contains("shell")) {
        database.close();
        resolve("");
        return;
      }
      const rows = database.transaction("shell").objectStore("shell").getAll();
      rows.addEventListener("error", () => resolve(""));
      rows.addEventListener("success", () => resolve(rows.result.map(String).join("\n")));
      rows.transaction!.addEventListener("complete", () => database.close());
    });
  });

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 2000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `computer-away-failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("the pairing page says the computer is reconnecting, why, and offers Start Cupola", async () => {
  await expect(page.getByText("Reconnecting to Test computer.")).toBeVisible();
  await expect(page.getByTestId("pair-connection-reason")).toHaveText(NOT_ANSWERING);
  await expect(page.getByTestId("reconnect-start")).toHaveText("Start Cupola");
  await expect(page.getByTestId("reconnect-start")).toHaveAttribute("href", "cupola://start");
  await page.screenshot({ path: Path.join(evidenceDir, "not-running-pair.png") });
});

test("a new app tab starts and shows the computer as reconnecting, not an error page", async () => {
  const tab = await context.newPage();
  const errors: Array<string> = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  await tab.goto(`${origin}/index.html`);
  // The app itself, well inside the connection's own 12 s wait.
  await expect(tab.getByRole("button", { name: "Toggle main sidebar" }).first()).toBeVisible({ timeout: 10_000 });
  await expect(tab.getByText("notes-project").first()).toBeVisible({ timeout: 30_000 });
  const banner = tab.getByTestId("reconnect-banner");
  await expect(banner).toHaveText(NOT_ANSWERING, { timeout: 30_000 });
  await expect(banner).toHaveAttribute("data-kind", "notRunning");
  await expect(tab.getByTestId("reconnect-start")).toHaveText("Start Cupola");
  // Cupola's notice replaces T3's, which said neither why nor what to do.
  await expect(tab.getByText(/ is reconnecting$/)).toHaveCount(0);
  await expect(tab.getByText("Something went wrong.")).toHaveCount(0);
  await expect(tab).toHaveURL(new RegExp(`^${origin}/index\\.html`));
  expect(errors).toEqual([]);
  await tab.screenshot({ path: Path.join(evidenceDir, "not-running-app.png") });
  await tab.close();
});

test("the new tab page still searches, and says why a chat cannot start", async () => {
  const tab = await context.newPage();
  const opened = Date.now();
  await tab.goto("chrome://newtab/");
  await expect(tab.getByTestId("newtab-field")).toBeVisible();
  await expect(tab.getByTestId("reconnect-banner")).toHaveText(NOT_ANSWERING, { timeout: 30_000 });
  await expect(tab.getByTestId("reconnect-start")).toHaveText("Start Cupola");
  // Said as soon as it is known: an attempt to reach the computer has already failed, so the page
  // is not kept waiting the connection's 12 s for it to come back.
  const told = Date.now() - opened;
  console.log(`new tab: "not answering" shown ${told} ms after opening`);
  expect(told).toBeLessThan(6_000);
  await tab.getByTestId("newtab-field").fill("try to chat");
  const asked = Date.now();
  await tab.getByTestId("newtab-field").press("ControlOrMeta+Enter");
  await expect(tab.getByTestId("newtab-problem")).toHaveText(NOT_ANSWERING, { timeout: 30_000 });
  expect(Date.now() - asked).toBeLessThan(6_000);
  // The text stays in the field for when the computer is back.
  await expect(tab.getByTestId("newtab-field")).toHaveValue("try to chat");
  await tab.screenshot({ path: Path.join(evidenceDir, "not-running-newtab.png") });
  await tab.close();
});

test("Start Cupola with no Cupola.app here says Cupola isn't installed, with the install page", async () => {
  test.setTimeout(START_WAIT_MS + 90_000);
  const tab = await context.newPage();
  await tab.goto("chrome://newtab/");
  const start = tab.getByTestId("reconnect-start");
  await expect(start).toHaveText("Start Cupola", { timeout: 30_000 });
  await start.click();
  // Nothing handles cupola:// in this browser: the page stays, and waits for the computer.
  await expect(start).toHaveText("Starting…");
  await expect(tab).toHaveURL(`${origin}/newtab.html`);
  await tab.screenshot({ path: Path.join(evidenceDir, "starting-newtab.png") });
  const banner = tab.getByTestId("reconnect-banner");
  await expect(banner).toHaveText(NOT_INSTALLED, { timeout: START_WAIT_MS + 20_000 });
  await expect(banner).toHaveAttribute("data-kind", "notInstalled");
  const install = tab.getByTestId("reconnect-install");
  await expect(install).toHaveText("Get Cupola");
  await expect(install).toHaveAttribute("href", "https://github.com/swaymun/cupola/releases/latest");
  await tab.screenshot({ path: Path.join(evidenceDir, "not-installed-newtab.png") });
  await tab.close();
});
