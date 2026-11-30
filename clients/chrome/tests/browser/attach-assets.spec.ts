/**
 * Files between a Cupola tab and the computer, in T3's own app against a throwaway Cupola host
 * (tsHost.ts): a picture attached in a chat uploads and shows, a Project's icon loads, a file that
 * is not the picture its type says is refused by the computer, and Settings → About and the
 * sidebar show Cupola's version and the computer's name in Cupola.
 *
 * A tab reaches no server: T3's upload link and asset links name "this computer"
 * (`*.cupola.invalid`). The upload goes through the worker's port in chunks the computer stages
 * (docs/protocol/RPC.md, "HTTP through `http.request`", Uploads); a picture's address becomes the
 * extension's own `/computer-file/…`, which the worker answers from the computer
 * (extension/src/app/computerFiles.ts, extension/src/worker/computerFiles.ts).
 *
 * Captures go to .local/evidence/EXT-ATTACH-ASSETS/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import * as Zlib from "node:zlib";
import { chromium, expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

import { CALL_LOG_REQUEST, type CallLogEntry } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs, extensionDir } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-ATTACH-ASSETS/ui");
const capturePrefix = process.env.CUPOLA_CAPTURE_PREFIX ?? "after";
const PROJECT = "notes-project";
const COMPUTER = "Studio computer";
/** The version of T3's web app this build was made from (its package.json), which About no longer leads with. */
const WEB_APP_VERSION = (
  JSON.parse(FS.readFileSync(Path.resolve(import.meta.dirname, "../../../t3/upstream/apps/web/package.json"), "utf8")) as { version: string }
).version;
const manifestVersion = (JSON.parse(FS.readFileSync(Path.join(extensionDir, "manifest.json"), "utf8")) as { version: string }).version;

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

/** A real PNG of one colour: signature, IHDR, one IDAT, IEND, with their checksums. */
function png(width: number, height: number, [red, green, blue]: readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", Zlib.deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PROJECT_ICON = png(32, 32, [20, 120, 220]);
const RED = png(96, 64, [220, 30, 30]);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let workspaceRoot = "";
const pageLog: Array<string> = [];
const outside: Array<string> = [];

const capture = (name: string) => page.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-${name}`) });

async function t3Call<T>(target: Page, tag: string, payload: unknown): Promise<T> {
  return target.evaluate(
    ({ tag, payload }) =>
      new Promise<unknown>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error(`${tag}: no answer in 30 s`)), 30_000);
        socket.addEventListener("open", () =>
          socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })),
        );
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

const callLog = (): Promise<ReadonlyArray<CallLogEntry>> =>
  page.evaluate((request) => chrome.runtime.sendMessage(request) as Promise<ReadonlyArray<CallLogEntry>>, CALL_LOG_REQUEST);

/** The picture an `<img>` shows: its address, and whether the browser decoded it. */
const pictureOf = (image: Locator): Promise<{ readonly src: string; readonly width: number }> =>
  image.evaluate((element) => ({ src: (element as HTMLImageElement).currentSrc, width: (element as HTMLImageElement).naturalWidth }));

/** A new chat's draft in T3's app, with one of the replay agent's scenarios as its model. */
async function draftWith(scenario: string): Promise<void> {
  await page.goto(`${origin}/index.html`);
  await expect(page.locator("[data-draft-project-trigger]").first()).toBeVisible({ timeout: 30_000 });
  await page.locator("[data-chat-composer-footer] .group\\/model-trigger").first().click();
  await expect(page.getByPlaceholder("Search models...")).toBeVisible({ timeout: 10_000 });
  await page.keyboard.type(scenario);
  await page.getByRole("option", { name: new RegExp(scenario) }).first().click();
  await expect(page.locator("[data-chat-composer-footer] .group\\/model-trigger").first()).toContainText(scenario, { timeout: 10_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("Search models...")).toHaveCount(0, { timeout: 10_000 });
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost({ hostName: COMPUTER });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-files-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  // Nothing a tab asks for may leave the computer: only the extension itself and loopback.
  context.on("request", (request) => {
    const url = request.url();
    if (!/^(chrome-extension:|chrome:|blob:|data:|about:|devtools:|http:\/\/127\.0\.0\.1[:/])/.test(url)) outside.push(url);
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  const created = await t3Call<{ workspaceRoot: string; projectId: string }>(page, "projects.createNew", { name: PROJECT });
  workspaceRoot = created.workspaceRoot;
  // The Project's icon, chosen as T3's Project settings choose one: a picture in its folder.
  FS.writeFileSync(Path.join(workspaceRoot, "project-mark.png"), PROJECT_ICON);
  await t3Call(page, "projects.mutate", {
    type: "project.update",
    commandId: `cmd-icon-${Date.now()}`,
    projectId: created.projectId,
    faviconPath: "project-mark.png",
  });
  await t3Call(page, "server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "devReplay",
      instance: {
        driver: "acpRegistry",
        displayName: "Replay agent",
        config: { source: "local", commandPath: hostNode(), commandArgs: [REPLAY_AGENT] },
      },
    },
  });
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`call log:\n${JSON.stringify(await callLog().catch(() => null))}`);
  console.log(`host output (warnings):\n${(host?.output() ?? "").split("\n").filter((line, index, all) => /WARN|ERROR|declared|found|reason/.test(line) || /WARN|ERROR/.test(all[index - 1] ?? "")).slice(-40).join("\n")}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("a Project's icon loads from the computer", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  // T3's app fetches the icon's bytes and shows them as a data address (a large one scaled down);
  // with no answer for the fetch it shows its own drawn letters instead.
  const icon = page.locator(`img[src="data:image/png;base64,${PROJECT_ICON.toString("base64")}"]`).first();
  await expect(icon).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await pictureOf(icon)).width, { timeout: 30_000 }).toBe(32);
  const asked = (await callLog()).filter((entry) => entry.kind === "http" && entry.name === "GET /api/assets/…");
  expect(asked.map((entry) => entry.outcome)).toEqual(["answered"]);
  // No picture is left naming an address nothing answers.
  await expect(page.locator('img[src*="cupola.invalid"]')).toHaveCount(0);
  await capture("project-icon.png");
});

const uploads = async (): Promise<ReadonlyArray<CallLogEntry>> =>
  (await callLog()).filter((entry) => entry.kind === "http" && entry.name === "POST /api/attachments/upload/…");

test("a picture attached in a chat uploads to the computer and shows", async () => {
  await draftWith("Showcase");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "red.png", mimeType: "image/png", buffer: RED });
  // The composer shows the picture at once (the browser's own copy); the upload is what the send needs.
  await expect(page.locator('[data-chat-composer-form] img, form img').first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await uploads()).map((entry) => `${entry.count} ${entry.outcome}`), { timeout: 30_000 }).toEqual(["1 answered"]);
  await expect(page.getByText(/failed to upload/i)).toHaveCount(0);
  await capture("attached.png");

  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type("What is in this picture?");
  await page.keyboard.press("Enter");
  // The sent message shows the picture from the computer: T3's asset link, on the extension's own
  // address, answered by the worker with the bytes the computer named.
  const sent = page.locator(`img[src^="${origin}/computer-file/api/assets/"]`).first();
  await expect(sent).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await pictureOf(sent)).width, { timeout: 30_000 }).toBe(96);
  await expect(page.locator('img[src*="cupola.invalid"]')).toHaveCount(0);
  const shown = (await callLog()).filter((entry) => entry.name === "GET /computer-file/api/assets/…");
  expect(shown.map((entry) => entry.outcome)).toEqual(["answered"]);
  // The replay agent takes no pictures, so its turn ends in T3's "Provider error": the message
  // and its picture are what this test is about. The notice is closed for the capture.
  const notice = page.getByRole("button", { name: /dismiss|close/i }).first();
  if (await notice.isVisible().catch(() => false)) await notice.click();
  await capture("sent.png");
});

/**
 * A 5 MB PNG that does not compress (random pixels, stored deflate blocks): forty chunks the
 * computer stages, then one post of the whole file to T3. The owner saw every picture refused with
 * "The connection to the computer dropped while sending." (plans/2026-11-21-chrome-image-attach.md).
 */
function largePng(): Buffer {
  const width = 1024;
  const height = 1700;
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  // Deterministic noise, so a failure reproduces with the same bytes.
  let seed = 0x2f6b_1d93;
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let index = 0; index < pixels.length; index += 1) {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    pixels[index] = index % (width * 3 + 1) === 0 ? 0 : seed >>> 24;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", Zlib.deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("a 5 MB picture attached in a chat uploads to the computer and shows", async () => {
  const big = largePng();
  expect(big.length).toBeGreaterThan(5 * 1000 * 1000);
  await draftWith("Showcase");
  const before = (await uploads())[0]?.count ?? 0;
  const started = Date.now();
  await page.locator('input[type="file"]').first().setInputFiles({ name: "large.png", mimeType: "image/png", buffer: big });
  await expect.poll(async () => (await uploads()).map((entry) => `${entry.count} ${entry.outcome}`), { timeout: 120_000 }).toEqual([`${before + 1} answered`]);
  console.log(`5 MB picture (${big.length} bytes) uploaded in ${Date.now() - started} ms`);
  await expect(page.getByText(/failed to upload/i)).toHaveCount(0);
  expect(pageLog.filter((line) => line.includes("the file was not attached"))).toEqual([]);
  await capture("attached-large.png");

  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type("And this one?");
  await page.keyboard.press("Enter");
  const sent = page.locator(`img[src^="${origin}/computer-file/api/assets/"]`).last();
  await expect(sent).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await pictureOf(sent)).width, { timeout: 60_000 }).toBe(1024);
  const notice = page.getByRole("button", { name: /dismiss|close/i }).first();
  if (await notice.isVisible().catch(() => false)) await notice.click();
  await capture("sent-large.png");
});

test("a picture still uploads when Chrome stops Cupola's worker in the middle of sending it", async () => {
  const big = largePng();
  await draftWith("Showcase");
  // Upstream's composer reports upload progress; the first report means chunks are going out.
  await page.evaluate(() => {
    const state = globalThis as unknown as { cupolaUploadProgress?: number };
    state.cupolaUploadProgress = 0;
    const open = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: Parameters<typeof open>) {
      this.upload.addEventListener("progress", (event) => {
        state.cupolaUploadProgress = Math.max(state.cupolaUploadProgress ?? 0, event.total > 0 ? event.loaded / event.total : 0);
      });
      return open.apply(this, args);
    };
  });
  await page.locator('input[type="file"]').first().setInputFiles({ name: "interrupted.png", mimeType: "image/png", buffer: big });
  await page.waitForFunction(() => {
    const progress = (globalThis as unknown as { cupolaUploadProgress?: number }).cupolaUploadProgress ?? 0;
    return progress > 0 && progress < 0.6;
  }, undefined, { timeout: 30_000, polling: 10 });
  // What Chrome does to an extension's worker it decides to stop: its ports to the tab drop.
  const devtools = await context.newCDPSession(page);
  await devtools.send("ServiceWorker.enable");
  await devtools.send("ServiceWorker.stopAllWorkers");
  await devtools.detach();
  const stoppedAt = (await page.evaluate(() => (globalThis as unknown as { cupolaUploadProgress?: number }).cupolaUploadProgress ?? 0));
  console.log(`worker stopped at ${Math.round(stoppedAt * 100)}% acknowledged`);
  // The new worker's call log starts empty: the resumed upload is its only one.
  await expect.poll(async () => (await uploads().catch(() => [])).map((entry) => `${entry.count} ${entry.outcome}`), { timeout: 120_000 }).toEqual(["1 answered"]);
  await expect(page.getByText(/failed to upload/i)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry upload for interrupted.png" })).toHaveCount(0);
  expect(pageLog.filter((line) => line.includes("the file was not attached"))).toEqual([]);
  await capture("attached-after-worker-stop.png");
});

test("a file attached in a chat uploads, and the agent's turn runs with it", async () => {
  await draftWith("Showcase");
  const before = (await uploads())[0]?.count ?? 0;
  await page.locator('input[type="file"]').first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Remember the milk.\n") });
  await expect(page.getByText("notes.txt").first()).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await uploads()).map((entry) => `${entry.count} ${entry.outcome}`), { timeout: 30_000 }).toEqual([`${before + 1} answered`]);
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type("Read my notes");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Read my notes").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText("Provider error")).toHaveCount(0);
  await capture("file-sent.png");
});

test("a file that is not the picture its type says is refused by the computer, and the chat offers to retry", async () => {
  await draftWith("Showcase");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "fake.png",
    mimeType: "image/png",
    buffer: Buffer.from("<html><script>alert(1)</script></html>"),
  });
  // T3's composer marks the attachment failed and offers to send it again.
  await expect(page.getByRole("button", { name: "Retry upload for fake.png" })).toBeVisible({ timeout: 30_000 });
  // Upstream shows only that it failed; the computer's reason is in the page's console.
  expect(pageLog.filter((line) => line.includes("This file isn't the kind of file its name says, so it wasn't attached."))).toHaveLength(1);
  await capture("refused.png");
});

test("Settings → About shows Cupola's version, and the computer has one name everywhere", async () => {
  await page.goto(`${origin}/index.html#/settings/about`);
  // Version is Cupola's (the extension's), not the version of the web app this build was made from.
  await expect(page.getByTestId("cupola-version")).toHaveText(manifestVersion, { timeout: 30_000 });
  const about = page.locator("main, body").first();
  await expect(about).not.toContainText(WEB_APP_VERSION);
  // The Welcome row promises what the welcome page offers here: no phone setup in Chrome.
  await expect(page.getByText("See your agents and import projects.")).toBeVisible();
  await expect(page.getByText(/set up your phone/i)).toHaveCount(0);
  await capture("about.png");
  // The web app's version is one click away, for whoever is diagnosing a build.
  await page.getByTestId("cupola-developer-details").locator("summary").click();
  await expect(page.getByTestId("cupola-developer-details")).toContainText(`Web app ${WEB_APP_VERSION}`);
  await capture("about-developer-details.png");

  // The computer's name in Cupola (the pairing page's) is the one T3's app shows, not the system's.
  await page.goto(`${origin}/pair.html`);
  await expect(page.getByText(COMPUTER).first()).toBeVisible({ timeout: 30_000 });
  await capture("name-pair.png");
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(COMPUTER).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("body")).not.toContainText(OS.hostname());
  await capture("name-app.png");
});

test("nothing a tab asked for left this computer", () => {
  expect(outside).toEqual([]);
});
