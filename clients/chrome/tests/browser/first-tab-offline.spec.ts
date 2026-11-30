/**
 * The first app tab opened while the computer is quiet (W18-CHROME-FIRST-TAB-OFFLINE). A browser
 * that paired but never opened the app has nothing kept to start T3's app from (the computer's
 * descriptor and sign-in answer, worker/host/sideChannels.ts, and T3's own saved Projects in
 * IndexedDB). Such a tab used to end on T3's "Something went wrong."; and on T3 Code v0.1.12, whose
 * app saves the Projects seconds after it shows them, a tab opened after the computer dropped within
 * those seconds started from nothing and said "No projects yet" on a computer that has Projects.
 *
 * Now the tab says why the computer is not connected, in Cupola's sentence with Start Cupola
 * (app/reconnect.tsx), until the computer answers, then starts T3's app by itself (app/startGate.tsx).
 *
 * - Fresh profile, paired, the host stopped, the app opened: the sentence, no error page; the same
 *   computer started again on its port: the app starts in that tab with no click.
 * - The host drops a moment after a new app tab shows the Projects: that tab keeps them and shows the
 *   sentence; a tab opened next, with T3's saved copy gone (v0.1.12's late write), shows the sentence,
 *   never "No projects yet".
 *
 * Captures and timings go to .local/evidence/W18-CHROME-FIRST-TAB-OFFLINE/ui/ (`CUPOLA_CAPTURE_PREFIX=before`
 * names a run on the build without the change).
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-FIRST-TAB-OFFLINE/ui");
const prefix = process.env.CUPOLA_CAPTURE_PREFIX ?? "after";
/** host/connection.ts NOT_RUNNING. */
const NOT_ANSWERING = "Cupola isn't running on this computer.";
const PROJECT = "offline-project";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let context: BrowserContext;
let page: Page;
let profile: string;
let scratch: string;
/** The paired computer's own folders and port: started again with them it is the same computer. */
let own: { home: string; baseDir: string; dataDir: string };
let ownPort: number;
let host: TsHost | undefined;

const log = (line: string) => {
  console.log(line);
  FS.appendFileSync(Path.join(evidenceDir, `${prefix}-first-tab-offline.log`), `${new Date().toISOString()} ${line}\n`);
};
const capture = (tab: Page, name: string) => tab.screenshot({ path: Path.join(evidenceDir, `${prefix}-${name}.png`) });

async function startHost(): Promise<TsHost> {
  host = await startTsHost({ hostName: "Test computer", ...own, ...(ownPort === undefined ? {} : { port: ownPort }) });
  ownPort = host.port;
  return host;
}
async function stopHost(): Promise<void> {
  const stopping = host;
  host = undefined;
  await stopping?.stop();
}

/** The pairing page's view of the connection, once it says the worker noticed the computer is gone. */
async function workerSeesItGone(): Promise<void> {
  await page.goto(`${origin}/pair.html`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "reconnecting", { timeout: 60_000 });
}

/** One T3 call over the app tab's own socket (the worker carries it to the computer). */
const t3Call = (tab: Page, tag: string, payload: unknown) =>
  tab.evaluate(
    ({ tag, payload }) =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error(`${tag}: no answer in 30 s`)), 30_000);
        socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })));
        socket.addEventListener("message", (event: MessageEvent) => {
          const frame = JSON.parse(String(event.data)) as { _tag: string; requestId?: string; exit?: { _tag: string } };
          if (frame._tag !== "Exit" || frame.requestId !== "1") return;
          clearTimeout(timer);
          socket.close();
          if (frame.exit?._tag === "Success") resolve();
          else reject(new Error(`${tag} failed: ${JSON.stringify(frame).slice(0, 600)}`));
        });
      }),
    { tag, payload },
  );

/** In a page: removes T3's saved copy of the Projects (storage.ts: database, `shell` store). */
const forgetSavedShell = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const opening = indexedDB.open("t3code:connection-runtime");
    opening.addEventListener("error", () => reject(opening.error));
    opening.addEventListener("success", () => {
      const database = opening.result;
      if (!database.objectStoreNames.contains("shell")) {
        database.close();
        resolve();
        return;
      }
      const clearing = database.transaction("shell", "readwrite");
      clearing.objectStore("shell").clear();
      clearing.addEventListener("complete", () => {
        database.close();
        resolve();
      });
      clearing.addEventListener("error", () => reject(clearing.error));
    });
  });

/** A new app tab, with what it throws kept. */
async function openApp(): Promise<{ tab: Page; errors: Array<string> }> {
  const tab = await context.newPage();
  const errors: Array<string> = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => {
    if (message.type() === "error") console.log(`console error in ${tab.url()}: ${message.text()}`);
  });
  await tab.goto(`${origin}/index.html`);
  return { tab, errors };
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  FS.rmSync(Path.join(evidenceDir, `${prefix}-first-tab-offline.log`), { force: true });
  scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-first-tab-"));
  own = { home: Path.join(scratch, "home"), baseDir: Path.join(scratch, "base"), dataDir: Path.join(scratch, "cupola-data") };
  for (const dir of Object.values(own)) FS.mkdirSync(dir, { recursive: true });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-first-tab-profile-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  page = await context.newPage();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 2000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `${prefix}-failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
  if (host !== undefined) console.log(`host ${host.port} output:\n${host.output().slice(-3000)}`);
});

test.afterAll(async () => {
  await context?.close();
  await stopHost();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (scratch) FS.rmSync(scratch, { recursive: true, force: true });
});

test("the first app tab with the computer quiet says why, then starts when the computer answers", async () => {
  // Paired, and the app never opened: nothing kept to start it from.
  await startHost();
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host!);
  const kept = await page.evaluate(() => chrome.storage.local.get(["cupolaComputerDescriptor", "cupolaComputerAuth"]));
  expect(kept).toEqual({});
  await stopHost();
  await workerSeesItGone();
  log(`paired with 127.0.0.1:${ownPort}, then stopped it; nothing kept: ${JSON.stringify(kept)}`);

  const opened = Date.now();
  const { tab, errors } = await openApp();
  const sentence = tab.getByText(NOT_ANSWERING).first();
  await expect(sentence).toBeVisible({ timeout: 30_000 });
  // On screen, over T3's splash (the gate is styled before T3's app loads its own styles).
  await expect(tab.getByTestId("start-gate")).toBeInViewport({ ratio: 1 });
  await expect(sentence).toBeInViewport();
  expect(await tab.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest("#cupola-start-gate") !== null)).toBe(true);
  log(`the sentence showed ${Date.now() - opened} ms after the tab opened`);
  await expect(tab.getByTestId("reconnect-start")).toHaveText("Start Cupola");
  // Still the sentence well after T3's own 10 s descriptor wait would have ended on its error page.
  await expect
    .poll(async () => ({ held: Date.now() - opened >= 25_000, sentence: await sentence.isVisible(), error: await tab.getByText("Something went wrong.").count() }), {
      timeout: 40_000,
      intervals: [1_000],
    })
    .toEqual({ held: true, sentence: true, error: 0 });
  await expect(tab).toHaveURL(new RegExp(`^${origin}/index\\.html`));
  await capture(tab, "first-tab-quiet");
  log("after 25 s: still the sentence, no error page");

  // The same computer comes back on its port: the app starts in that tab, no click. A computer with
  // no Project yet opens on T3's welcome steps.
  await startHost();
  const answering = Date.now();
  await expect(tab.getByText("Welcome to Cupola")).toBeVisible({ timeout: 30_000 });
  await expect(tab.getByText("Setting up Test computer.")).toBeVisible();
  await expect(tab.getByText(NOT_ANSWERING)).toHaveCount(0, { timeout: 30_000 });
  await expect(tab.getByText("Something went wrong.")).toHaveCount(0);
  log(`the app started ${Date.now() - answering} ms after the computer answered`);
  expect(errors).toEqual([]);
  await capture(tab, "first-tab-recovered");
  await tab.close();
});

test("the computer dropping seconds after a new tab opens never shows No projects yet", async () => {
  // Run on its own (`--grep`), this test pairs first.
  if (host === undefined) {
    await startHost();
    await page.goto(`${origin}/pair.html`);
    await pairWithCommand(page, host!);
  }
  // A Project on the computer, as on any day.
  const { tab: first } = await openApp();
  await t3Call(first, "projects.createNew", { name: PROJECT });
  await first.reload();
  await expect(first.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  // A first load: T3 has not saved the Projects yet.
  await first.evaluate(forgetSavedShell);
  await first.close();

  // A new tab shows the Projects, and the computer drops within seconds.
  const { tab, errors } = await openApp();
  await expect(tab.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  const shownAt = Date.now();
  await stopHost();
  log(`the computer stopped ${Date.now() - shownAt} ms after the new tab showed ${PROJECT}`);
  await expect(tab.getByTestId("reconnect-banner")).toHaveText(NOT_ANSWERING, { timeout: 30_000 });
  await expect(tab.getByText(PROJECT).first()).toBeVisible();
  await expect(tab.getByText("No projects yet")).toHaveCount(0);
  expect(errors).toEqual([]);
  await capture(tab, "dropped-tab");

  // T3 Code v0.1.12 saves the Projects seconds after it shows them: a drop inside those seconds left
  // nothing saved. The next tab says why the computer is not connected, not that it has no Projects.
  await tab.evaluate(forgetSavedShell);
  await workerSeesItGone();
  const next = await openApp();
  await expect(next.tab.getByText(NOT_ANSWERING).first()).toBeInViewport({ timeout: 30_000 });
  await expect
    .poll(async () => ({ empty: await next.tab.getByText("No projects yet").count(), error: await next.tab.getByText("Something went wrong.").count() }), {
      timeout: 20_000,
      intervals: [1_000],
    })
    .toEqual({ empty: 0, error: 0 });
  // And it holds: polled for 15 s more.
  const since = Date.now();
  await expect
    .poll(async () => ({ held: Date.now() - since >= 15_000, empty: await next.tab.getByText("No projects yet").count() }), { timeout: 30_000, intervals: [1_000] })
    .toEqual({ held: true, empty: 0 });
  expect(next.errors).toEqual([]);
  await capture(next.tab, "next-tab-nothing-saved");
  log("the next tab with nothing saved shows the sentence, never No projects yet");

  // The computer comes back: both tabs show its Projects.
  await startHost();
  await expect(next.tab.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  await expect(next.tab.getByText(NOT_ANSWERING)).toHaveCount(0, { timeout: 30_000 });
  await expect(tab.getByTestId("reconnect-banner")).toHaveCount(0, { timeout: 30_000 });
  await capture(next.tab, "next-tab-recovered");
  log("the computer answered again: the next tab shows its Projects");
});
