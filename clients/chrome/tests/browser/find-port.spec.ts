/**
 * The paired computer moves to another port (W18-CHROME-FIND-PORT, owner 2026-11-23: Cupola came
 * back on the default port 127.0.0.1:3777 with the same host key, and the extension kept dialing the
 * old port with nothing to click). While the saved address is quiet the worker also looks at the
 * default port (worker/host/connection.ts `lookElsewhere`):
 * - a Cupola there with another host key is never used: the worker reports `differentComputer`,
 *   that Cupola gets no device, and the browser reconnects to its own computer when it is back;
 * - the same computer there (its host key, its data) is used with no clicks: the pairing's address
 *   becomes 127.0.0.1:3777 and the browser reconnects within about 10 s.
 *
 * A test never listens on 3777: the browser's 3777 goes to a stand-in port (extension.ts
 * `noLiveHost`), where the throwaway hosts (tsHost.ts) listen. The host signs its proof for the
 * address the browser dialed (127.0.0.1:3777), as a host on 3777 would.
 *
 * Captures and timings go to .local/evidence/W18-CHROME-FIND-PORT/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { LINK_STATE_REQUEST, type LinkStateReport } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs, extensionDir } from "./extension.ts";
import { standInPort } from "./fixtureHost.ts";
import { pairWithCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-FIND-PORT/ui");
const reasonEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RECONNECT-REASON/ui");
/** Acceptance: the moved computer is connected again within about 10 s of answering, with no clicks. */
const FOUND_WITHIN_MS = 12_000;

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let context: BrowserContext;
let page: Page;
let profile: string;
let scratch: string;
let defaultStandIn: number;
/** The paired computer's own folders: started again with them it is the same computer. */
let own: { home: string; baseDir: string; dataDir: string };
let ownPort: number;
const hosts = new Set<TsHost>();

const log = (line: string) => {
  console.log(line);
  FS.appendFileSync(Path.join(evidenceDir, "find-port.log"), `${new Date().toISOString()} ${line}\n`);
};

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
const devicesOf = (host: TsHost) => host.api<ReadonlyArray<unknown>>("GET", "/api/v1/devices");

/** Waits for the worker's phase, polling its link state; returns ms waited. */
async function phase(want: LinkStateReport["phase"], timeout: number): Promise<number> {
  const began = Date.now();
  await expect.poll(async () => (await linkState()).phase, { timeout, intervals: [250] }).toBe(want);
  return Date.now() - began;
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  FS.mkdirSync(reasonEvidenceDir, { recursive: true });
  FS.rmSync(Path.join(evidenceDir, "find-port.log"), { force: true });
  scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-find-port-"));
  own = { home: Path.join(scratch, "home"), baseDir: Path.join(scratch, "base"), dataDir: Path.join(scratch, "cupola-data") };
  for (const dir of Object.values(own)) FS.mkdirSync(dir, { recursive: true });
  defaultStandIn = await standInPort();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-find-port-profile-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1200, height: 760 },
    args: extensionArgs(extensionDir, defaultStandIn),
  });
  page = await context.newPage();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 2000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `find-port-failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
  for (const host of hosts) console.log(`host ${host.port} output:\n${host.output().slice(-3000)}`);
});

test.afterAll(async () => {
  await context?.close();
  for (const host of [...hosts]) await stop(host);
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (scratch) FS.rmSync(scratch, { recursive: true, force: true });
});

test("a Cupola with another key on the default port is never used: the worker says differentComputer", async () => {
  // Paired on a port of its own (the owner's `--port 3790`), with nothing on the default port.
  const first = await start(own);
  ownPort = first.port;
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, first);
  expect(await savedAddress()).toBe(`http://127.0.0.1:${ownPort}`);
  log(`paired with the computer on 127.0.0.1:${ownPort}`);

  // Another Cupola (its own key) comes up on the default port, then the paired one stops.
  const other = await start({ port: defaultStandIn });
  const devicesBefore = JSON.stringify(await devicesOf(other));
  await stop(first);
  const stopped = Date.now();
  const waited = await phase("differentComputer", 30_000);
  log(`differentComputer reported ${Date.now() - stopped} ms after the paired computer stopped (polled ${waited} ms)`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "differentComputer", { timeout: 20_000 });
  await expect(page.getByTestId("pair-connection-reason")).toContainText("A different Cupola is running here");
  await page.screenshot({ path: Path.join(evidenceDir, "different-computer-pair.png") });
  // The pairing page and the new tab say it in one sentence with one action, Pair again
  // (app/reconnect.tsx; W18-CHROME-RECONNECT-REASON).
  await expect(page.getByTestId("reconnect-pair")).toHaveText("Pair again");
  const newTab = await context.newPage();
  await newTab.goto("chrome://newtab/");
  await expect(newTab.getByTestId("reconnect-banner")).toHaveText("A different Cupola is running here.", { timeout: 20_000 });
  await expect(newTab.getByTestId("reconnect-pair")).toHaveText("Pair again");
  await newTab.screenshot({ path: Path.join(reasonEvidenceDir, "different-computer-phase-newtab.png") });
  await newTab.close();
  // Still never used after several more looks (they come at most 5 s apart): the state holds, no
  // socket connected, the address stays, and nothing was paired there.
  const connects = (await linkState()).socketsConnected;
  const since = Date.now();
  await expect
    .poll(async () => ({ held: Date.now() - since >= 12_000, ...(({ phase, socketsConnected }) => ({ phase, socketsConnected }))(await linkState()) }), {
      timeout: 20_000,
      intervals: [1_000],
    })
    .toEqual({ held: true, phase: "differentComputer", socketsConnected: connects });
  expect(await savedAddress()).toBe(`http://127.0.0.1:${ownPort}`);
  expect(JSON.stringify(await devicesOf(other))).toBe(devicesBefore);
  log(`the other Cupola's devices are unchanged: ${devicesBefore.slice(0, 200)}`);

  // Its own computer comes back on its own port: connected again, still at that address.
  await stop(other);
  await start({ ...own, port: ownPort });
  const back = await phase("connected", 30_000);
  expect(await savedAddress()).toBe(`http://127.0.0.1:${ownPort}`);
  log(`own computer back on 127.0.0.1:${ownPort}: connected after ${back} ms`);
});

test("the same computer on the default port is found with no clicks and the pairing moves there", async () => {
  // Cupola is open in a tab, as on the owner's day, when the computer goes away.
  const app = await context.newPage();
  await app.goto(`${origin}/index.html`);
  // A Project, so the app opens on its chats (a host with none opens on T3's welcome steps).
  await app.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error("projects.createNew: no answer in 30 s")), 30_000);
        socket.addEventListener("open", () =>
          socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "projects.createNew", payload: { name: "port-project" }, headers: [] })),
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
  await app.goto(`${origin}/index.html`);
  await expect(app.getByText("port-project").first()).toBeVisible({ timeout: 30_000 });
  const current = [...hosts][0]!;
  await stop(current);
  await phase("reconnecting", 30_000);
  await page.goto(`${origin}/pair.html`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "reconnecting", { timeout: 20_000 });
  await page.screenshot({ path: Path.join(evidenceDir, "before-reconnecting-pair.png") });
  // Cupola's notice, in place of T3's "is reconnecting" (app/reconnect.tsx).
  await expect(app.getByTestId("reconnect-banner")).toHaveText("Cupola isn't running on this computer.", { timeout: 30_000 });
  await app.screenshot({ path: Path.join(evidenceDir, "before-reconnecting-app.png") });
  log(`paired computer stopped on 127.0.0.1:${ownPort}; worker reconnecting`);

  // The same computer starts on the default port (Cupola started without its old --port).
  await start({ ...own, port: defaultStandIn });
  const answering = Date.now();
  log(`same computer answering on 127.0.0.1:3777 (stand-in ${defaultStandIn})`);
  const found = await phase("connected", 30_000);
  log(`connected ${found} ms after the computer answered on the default port (limit ${FOUND_WITHIN_MS} ms)`);
  expect(found).toBeLessThan(FOUND_WITHIN_MS);
  expect(await savedAddress()).toBe("http://127.0.0.1:3777");
  log(`pairing address now ${await savedAddress()}`);

  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 20_000 });
  await expect(page.getByText("Connected to Test computer.")).toBeVisible();
  await page.screenshot({ path: Path.join(evidenceDir, "after-connected-pair.png") });
  await expect(app.getByTestId("reconnect-banner")).toHaveCount(0, { timeout: 30_000 });
  await expect(app.getByText(/ is reconnecting$/)).toHaveCount(0);
  await app.screenshot({ path: Path.join(evidenceDir, "after-connected-app.png") });
  log(`app tab shows no reconnecting banner ${Date.now() - answering} ms after the computer answered`);
  await app.close();
});
