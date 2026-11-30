/**
 * The computer stops this browser, and every page says why in one sentence with one action, Pair
 * again (app/reconnect.tsx):
 * 1. A different Cupola answers on the paired port (another throwaway host, its own key, started on
 *    the port of the one the browser paired with): "A different Cupola is running here."
 * 2. Pair again opens the pairing page, which forgets the old pairing and pairs with the Cupola that
 *    answers now; the notice clears.
 * 3. The host refuses this browser (the owner disconnects it there: `devices.revoke`): the stopped
 *    sentence, and Pair again.
 * An app tab of a stopped computer opens the pairing page (worker/main.ts leadToPairing), so there the
 * notice is the pairing page's. The computer that is not running at all is computer-away.spec.ts.
 *
 * Captures go to .local/evidence/W18-CHROME-RECONNECT-REASON/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand, readCommand, runCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RECONNECT-REASON/ui");
/** host/connection.ts STOP_SENTENCES. */
const DIFFERENT = "A different Cupola is running here.";
const SIGNED_OUT = "This computer no longer accepts this browser: it was disconnected there, or its pairing ended.";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

let first: TsHost | undefined;
let second: TsHost | undefined;
let context: BrowserContext;
let page: Page;
let profile: string;

/** Opens the app once and makes a Project, so a later app tab has a composer and the worker kept the computer's answers. */
async function openAppWithProject(name: string): Promise<void> {
  await page.goto(`${origin}/index.html`);
  await page.evaluate(
    (project) =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error("projects.createNew: no answer in 30 s")), 30_000);
        socket.addEventListener("open", () =>
          socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "projects.createNew", payload: { name: project }, headers: [] })),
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
    name,
  );
  await page.reload();
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });
}

/** The notice on the new tab and in an app tab: `sentence` with Pair again. */
async function expectPairAgainEverywhere(sentence: string, capture: string): Promise<void> {
  const newTab = await context.newPage();
  await newTab.goto("chrome://newtab/");
  await expect(newTab.getByTestId("reconnect-banner")).toHaveText(sentence, { timeout: 30_000 });
  await expect(newTab.getByTestId("reconnect-banner")).toHaveAttribute("data-kind", "pairAgain");
  await expect(newTab.getByTestId("reconnect-pair")).toHaveText("Pair again");
  await expect(newTab.getByTestId("reconnect-start")).toHaveCount(0);
  await newTab.screenshot({ path: Path.join(evidenceDir, `${capture}-newtab.png`) });
  await newTab.close();

  // An app tab with a stopped computer shows the pairing page (worker/main.ts leadToPairing), which says
  // the same sentence with Pair again.
  const app = await context.newPage();
  await app.goto(`${origin}/index.html`);
  await expect(app).toHaveURL(`${origin}/pair.html`, { timeout: 30_000 });
  await expect(app.getByTestId("pair-connection-reason")).toHaveText(sentence, { timeout: 30_000 });
  await expect(app.getByTestId("reconnect-pair")).toHaveText("Pair again");
  await expect(app.getByText(/ is reconnecting$/)).toHaveCount(0);
  await app.screenshot({ path: Path.join(evidenceDir, `${capture}-app.png`) });
  await app.close();

  await page.goto(`${origin}/pair.html`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "stopped", { timeout: 30_000 });
  await expect(page.getByTestId("pair-connection-reason")).toHaveText(sentence);
  await expect(page.getByTestId("reconnect-pair")).toHaveText("Pair again");
  await page.screenshot({ path: Path.join(evidenceDir, `${capture}-pair.png`) });
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  first = await startTsHost({ hostName: "First computer" });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-reason-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  page = await context.newPage();
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, first);
  await openAppWithProject("first-project");
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 2000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `reason-failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await first?.stop();
  await second?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("a different Cupola on the paired port: one sentence and Pair again on every page", async () => {
  const port = first!.port;
  await first!.stop();
  first = undefined;
  second = await startTsHost({ hostName: "Second computer", port });
  await expectPairAgainEverywhere(DIFFERENT, "different-computer");
});

test("Pair again pairs with the Cupola that answers now, and the notice clears", async () => {
  const newTab = await context.newPage();
  await newTab.goto("chrome://newtab/");
  await newTab.getByTestId("reconnect-pair").click();
  // The pairing page forgets the stopped pairing and asks the Cupola on the saved port for a code.
  await expect(newTab).toHaveURL(`${origin}/pair.html`);
  const { command } = await readCommand(newTab);
  const run = runCommand(second!, command);
  expect(run.status, run.stderr).toBe(0);
  await expect(newTab.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await expect(newTab.getByText("Connected to Second computer.")).toBeVisible({ timeout: 30_000 });
  await newTab.screenshot({ path: Path.join(evidenceDir, "pair-again-connected.png") });
  await newTab.goto("chrome://newtab/");
  await expect(newTab.getByTestId("newtab-field")).toBeVisible();
  await expect(newTab.getByTestId("reconnect-banner")).toHaveCount(0);
  await newTab.close();
});

test("the computer refuses this browser: its sentence and Pair again on every page", async () => {
  await openAppWithProject("second-project");
  const devices = await second!.api<ReadonlyArray<{ id?: string; deviceId?: string; kind?: string }>>("GET", "/api/v1/devices");
  const browser = devices.find((device) => device.kind === "browser") ?? devices[0];
  const id = browser?.deviceId ?? browser?.id;
  expect(id, JSON.stringify(devices)).toBeTruthy();
  await second!.api("POST", `/api/v1/devices/${encodeURIComponent(id!)}/revoke`, {});
  await expectPairAgainEverywhere(SIGNED_OUT, "refused");
});
