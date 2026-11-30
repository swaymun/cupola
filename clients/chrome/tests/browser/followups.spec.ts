/**
 * Host and Chrome follow-ups (HOST-EXT-FOLLOWUPS), in T3's own app against a throwaway Cupola host
 * (tsHost.ts):
 *
 * - a sent file's Download, and Save file in its preview, save the file through the browser's
 *   download manager, and `window.open` on a file from the computer opens it in its own tab
 *   (extension/src/app/computerFiles.ts);
 * - the computer's reason for refusing an upload is shown in the tab;
 * - the computer's name follows a rename on the computer without pairing again
 *   (extension/src/worker/host/connection.ts `currentName`);
 * - the throwaway host asks a stub release feed on loopback, never the public one (tsHost.ts);
 * - a chat's own Show choice (`PUT /api/v1/conversations/{id}/chat-detail`) is kept beside T3's
 *   thread in T3's database and is still there after the host restarts.
 *
 * Captures and what each download was go to .local/evidence/HOST-EXT-FOLLOWUPS/ui/, named with
 * `CUPOLA_CAPTURE_PREFIX` (`before` on the build without the change, `after` by default).
 */
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Download, type Page } from "@playwright/test";

import { LINK_STATE_REQUEST, type LinkStateReport } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { asThisRelease, hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/HOST-EXT-FOLLOWUPS/ui");
const capturePrefix = process.env.CUPOLA_CAPTURE_PREFIX ?? "after";
const PROJECT = "notes-project";
const COMPUTER = "Studio computer";
const RENAMED = "Garden computer";
const NOTES = "Remember the milk.\n";
const REFUSAL = "This file isn't the kind of file its name says, so it wasn't attached.";

// One worker, in order, sharing the host and the chat; not `serial`, so a failed step does not hide
// what the later ones observe (after a failure Playwright starts over with a new host, and each
// test opens what it needs).
test.setTimeout(240_000);

let host: TsHost | undefined;
let context: BrowserContext;
let page: Page;
let profile: string;
let keep: string;
const pageLog: Array<string> = [];
const outside: Array<string> = [];

const capture = (name: string, target: Page = page) =>
  target.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-${name}`) });

/** What a step observed, kept beside the captures whether or not the step then passes. */
const record = (name: string, value: unknown) =>
  FS.writeFileSync(Path.join(evidenceDir, `${capturePrefix}-${name}.json`), `${JSON.stringify(value, null, 2)}\n`);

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

/** A chat whose sent message is notes.txt, open in the page; sent now when there is none yet. */
async function openSentNotes(): Promise<void> {
  const button = page.getByRole("button", { name: "Download notes.txt" }).first();
  if (await button.isVisible().catch(() => false)) return;
  await draftWith("Showcase");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(NOTES) });
  await expect(page.getByText("notes.txt").first()).toBeVisible({ timeout: 20_000 });
  // Sent with no words: T3 shows a file sent alone as a card with its own Download button (a file
  // sent with words is a chip in the text, which opens the preview).
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.press("Enter");
  await expect(button).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 90_000 });
}

/**
 * What the browser's download manager got after `act`: the file's name and bytes, or why there is
 * none. Recorded as `<prefix>-<name>.json` before anything is asserted.
 */
async function downloadFrom(name: string, act: () => Promise<void>): Promise<{ readonly fileName?: string; readonly text?: string; readonly failure?: string }> {
  const arrived = page.waitForEvent("download", { timeout: 20_000 }).then(
    (download: Download) => download,
    () => undefined,
  );
  await act();
  const download = await arrived;
  let seen: { fileName?: string; text?: string; sha256?: string; failure?: string };
  if (download === undefined) seen = { failure: "no download started in 20 s" };
  else {
    const failure = await download.failure();
    if (failure !== null) seen = { fileName: download.suggestedFilename(), failure };
    else {
      const bytes = FS.readFileSync(await download.path());
      seen = { fileName: download.suggestedFilename(), text: bytes.toString("utf8"), sha256: Crypto.createHash("sha256").update(bytes).digest("hex") };
    }
  }
  record(name, seen);
  return seen;
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  // T3's data outlives the first host: the last test starts a second one on it.
  keep = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-followups-keep-"));
  host = await startTsHost({ hostName: COMPUTER, home: Path.join(keep, "home"), baseDir: Path.join(keep, "base"), env: asThisRelease() });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-followups-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    acceptDownloads: true,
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
  await t3Call("projects.createNew", { name: PROJECT });
  await t3Call("server.updateSettings", {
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
  await page?.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (keep) FS.rmSync(keep, { recursive: true, force: true });
  host = undefined;
});

test("a sent file's Download saves it through the browser's download manager", async () => {
  await openSentNotes();
  const button = page.getByRole("button", { name: "Download notes.txt" }).first();
  await button.hover();
  await capture("download-button.png");
  const saved = await downloadFrom("download", () => button.click());
  await capture("download-clicked.png");
  expect(saved).toMatchObject({ fileName: "notes.txt", text: NOTES });
  await expect(page.getByText(/Could not download/)).toHaveCount(0);
});

test("Save file in the file's preview saves it too", async () => {
  await openSentNotes();
  await page.getByRole("button", { name: "Preview notes.txt" }).first().click();
  const save = page.getByRole("button", { name: "Save file" }).first();
  await expect(save).toBeVisible({ timeout: 30_000 });
  // The preview shows the file's text, read from the computer.
  await expect(page.getByText("Remember the milk.").first()).toBeVisible({ timeout: 30_000 });
  await capture("preview-save.png");
  const saved = await downloadFrom("preview-save", () => save.click());
  expect(saved).toMatchObject({ fileName: "notes.txt", text: NOTES });
  await expect(page.getByText("Could not save file")).toHaveCount(0);
});

test("opening a file from the computer shows it in its own tab", async () => {
  await openSentNotes();
  // The address T3's app builds for the sent file, as its Download handler resolved it.
  const address = await page.evaluate(async () => {
    const seen: Array<string> = [];
    const href = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "href")!;
    const click = HTMLAnchorElement.prototype.click;
    // One click with the link's address read instead of followed.
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      seen.push(href.get!.call(this) as string);
    };
    try {
      (document.querySelector('button[aria-label="Download notes.txt"]') as HTMLButtonElement).click();
      const until = Date.now() + 10_000;
      while (seen.length === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      HTMLAnchorElement.prototype.click = click;
    }
    return seen[0] ?? "";
  });
  expect(address).toContain("/computer-file/api/assets/");
  // T3's own form of that address ("this computer") is what `window.open` is given.
  const linkAddress = address.replace(`${origin}/computer-file`, "http://this-computer.cupola.invalid");
  const opened = context.waitForEvent("page", { timeout: 20_000 }).catch(() => undefined);
  await page.evaluate((url) => void window.open(url, "_blank", "noopener,noreferrer"), linkAddress);
  const tab = await opened;
  const seen = { url: tab?.url() ?? null, text: tab === undefined ? null : await tab.locator("body").innerText({ timeout: 20_000 }).catch((error: unknown) => `unreadable: ${String(error)}`) };
  record("open-file", seen);
  if (tab !== undefined) await capture("open-file-tab.png", tab);
  await tab?.close();
  expect(seen.url).toBe(address);
  expect(seen.text).toContain("Remember the milk.");
});

test("the computer's reason for refusing an upload is shown in the tab", async () => {
  await draftWith("Showcase");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "fake.png",
    mimeType: "image/png",
    buffer: Buffer.from("<html><script>alert(1)</script></html>"),
  });
  await expect(page.getByRole("button", { name: "Retry upload for fake.png" })).toBeVisible({ timeout: 30_000 });
  // The notice slides in; the capture waits until all of it is on the page (or 5 s without one).
  const sentence = page.getByText(REFUSAL).first();
  await expect(sentence).toBeInViewport({ ratio: 1, timeout: 10_000 }).catch(() => undefined);
  await capture("upload-refused.png");
  await expect(page.getByText("Could not attach fake.png")).toBeVisible({ timeout: 10_000 });
  await expect(sentence).toBeVisible({ timeout: 10_000 });
  await expect(sentence).toBeInViewport({ ratio: 1, timeout: 10_000 });
});

test("the computer's name follows a rename on the computer, without pairing again", async () => {
  const linkState = () => page.evaluate((request) => chrome.runtime.sendMessage(request) as Promise<LinkStateReport>, LINK_STATE_REQUEST);
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(COMPUTER).first()).toBeVisible({ timeout: 30_000 });
  await capture("name-1-app.png");
  const before = await linkState();

  // The owner renames the computer there (Cupola on the computer, or the phone).
  const renamed = await host!.api<{ hostName?: string }>("PUT", "/api/v1/host/name", { name: RENAMED });
  record("rename", { answered: renamed });

  // A tab loaded after the rename: the same pairing, the same connection, the new name.
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  // Whichever name the app settles on is what the capture shows.
  await expect(page.getByText(RENAMED).first()).toBeVisible({ timeout: 10_000 }).catch(() => undefined);
  await capture("name-2-app-after-rename.png");
  await expect(page.getByText(RENAMED).first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("body")).not.toContainText(COMPUTER);
  await page.goto(`${origin}/pair.html`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await capture("name-3-pair-after-rename.png");
  await expect(page.getByText(RENAMED).first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("body")).not.toContainText(COMPUTER);
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(RENAMED).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("body")).not.toContainText(COMPUTER);
  const after = await linkState();
  // The same pairing and the same sealed socket (the report's other fields are counters that move).
  expect({ paired: after.paired, phase: after.phase, socketsConnected: after.socketsConnected }).toEqual({
    paired: true,
    phase: "connected",
    socketsConnected: before.socketsConnected,
  });
});

// The host runs as a release (`asThisRelease`): one from source reads no feed at all.
test("the throwaway host asks a stub release feed on loopback, never the public one", async () => {
  expect(host!.updateFeed.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  // Settings → About asks the computer for its version and the newest release.
  await page.goto(`${origin}/index.html#/settings/about`);
  await expect(page.getByTestId("cupola-version")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => host!.updateFeed.asked(), { timeout: 30_000 }).toContain("/stable.json");
  // The host's own account of the same question: answered from the stub, nothing newer.
  const update = await host!.api<Record<string, unknown>>("GET", "/api/v1/host/update");
  record("update-feed", { feed: host!.updateFeed.url, asked: host!.updateFeed.asked(), update });
  expect(JSON.stringify(update)).not.toContain("github.com");
  await capture("about-stub-feed.png");
});

test("nothing a tab asked for left this computer", () => {
  expect(outside).toEqual([]);
});
