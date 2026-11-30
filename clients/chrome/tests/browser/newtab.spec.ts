/**
 * The new tab's composer is T3's own, against a throwaway Cupola host (tsHost.ts: T3's server and
 * replay agent, no model):
 *
 * - with no Project yet (only T3's scratch "No project", which T3's pickers leave out): T3's empty
 *   wording, Add project (T3's Add project in the app, same tab) and Import chats from T3 Code;
 * - the Project, model and permissions menus are T3's components (search and Add project; the
 *   docked effort column and permissions footer; the four-mode permissions toggle);
 * - recent chats list only the chats a person started: a side chat T3 shows inside its parent is
 *   left out, and the parent is listed once, at its child's activity (subagents and delegated tasks
 *   follow the same rule: extension/src/worker/host/newChat.test.ts);
 * - the gear opens Settings and the mark opens the chats, both in the same tab;
 * - the gear sits in the bottom-left corner; the top right has Gmail, Images, Google's apps (a grid
 *   of ordinary links, keyboard reachable) and no account avatar: the extension has no
 *   chrome.identity (the permission is gone; build/checkOutput.ts refuses it).
 *
 * - a new tab opened while the worker redials (it woke as the computer came back at another address,
 *   or the computer answers late) shows no stale "Cupola isn't running" once the computer is
 *   connected: a request waits for the connection, and only the reconnect banner speaks about an
 *   outage (W18-CHROME-STALE-OUTAGE).
 *
 * Captures, light and dark, beside T3's own draft composer menus: .local/evidence/EXT-NEWTAB-T3/ui/<phase>/
 * (CUPOLA_EVIDENCE_PHASE, default "after"); recent chats: .local/evidence/EXT-NEWTAB-RECENT/ui/;
 * the redial: .local/evidence/W18-CHROME-STALE-OUTAGE/ui/<phase>/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { LINK_STATE_REQUEST, type LinkStateReport } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs, extensionDir } from "./extension.ts";
import { standInPort } from "./fixtureHost.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const phase = process.env.CUPOLA_EVIDENCE_PHASE ?? "after";
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-NEWTAB-T3/ui", phase);
const recentEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-NEWTAB-RECENT/ui");
const linksEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-NEWTAB-LINKS/ui");
const staleEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-STALE-OUTAGE/ui", phase);
/** host/connection.ts NOT_RUNNING. */
const NOT_RUNNING = "Cupola isn't running on this computer.";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
/** The computer's own folders: started again with them it is the same computer (the redial test). */
let keep: string;
/** Where the browser's port 3777 goes (extension.ts `noLiveHost`); nothing listens there until the redial test. */
let defaultStandIn: number;
const pageLog: Array<string> = [];

const capture = (name: string, target: Page = page) => target.screenshot({ path: Path.join(evidenceDir, name) });

const ownFolders = () => ({ home: Path.join(keep, "home"), baseDir: Path.join(keep, "base"), dataDir: Path.join(keep, "cupola-data") });

const linkPhase = async (target: Page) =>
  (await target.evaluate((message) => chrome.runtime.sendMessage(message) as Promise<LinkStateReport>, LINK_STATE_REQUEST)).phase;

/** What Chrome does to an extension's worker it decides to stop; the next message wakes a new one. */
async function stopWorker(target: Page): Promise<void> {
  const devtools = await context.newCDPSession(target);
  await devtools.send("ServiceWorker.enable");
  await devtools.send("ServiceWorker.stopAllWorkers");
  await devtools.detach();
}

const ask = <T>(target: Page, message: object): Promise<T> =>
  target.evaluate((value) => chrome.runtime.sendMessage(value) as Promise<T>, message);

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

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  keep = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-newtab-host-"));
  host = await startTsHost(ownFolders());
  defaultStandIn = await standInPort();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-newtab-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(extensionDir, defaultStandIn),
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);

  // T3's replay agent, and T3's scratch Project ("No project"), which no picker lists.
  await page.goto(`${origin}/index.html`);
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
  await t3Call(page, "projects.ensureScratch", {});
});

/** A tab whose import status is `answers`' (as polish.spec.ts scripts it); other messages reach the worker. */
async function scriptedTab(answers: Record<string, unknown>): Promise<Page> {
  const tab = await context.newPage();
  tab.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await tab.exposeFunction("__cupolaScripted", (type: string) => answers[type] ?? null);
  await tab.addInitScript(() => {
    const runtime = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.runtime;
    if (runtime?.sendMessage === undefined) return;
    const send = runtime.sendMessage.bind(runtime) as (message: unknown) => Promise<unknown>;
    const scripted = (globalThis as unknown as { __cupolaScripted: (type: string) => Promise<unknown> }).__cupolaScripted;
    (runtime as unknown as { sendMessage: (message: unknown) => Promise<unknown> }).sendMessage = async (message) => {
      const type = (message as { t?: unknown } | null)?.t;
      if (typeof type === "string" && type.startsWith("cupola.t3import.")) {
        const answer = await scripted(type);
        if (answer !== null) return answer;
      }
      return send(message);
    };
  });
  return tab;
}

const SCHEMES = ["light", "dark"] as const;

/** Waits for a popup's open animation to settle before a capture: every running animation finishes. */
const settled = (target: Page) =>
  target.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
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
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (keep) FS.rmSync(keep, { recursive: true, force: true });
});

test("no Project yet: T3's wording, Add project and the T3 Code import, not T3's scratch Project", async () => {
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("chrome://newtab/");
    const empty = page.getByTestId("newtab-no-project");
    await expect(empty).toContainText("Add a project to start your first thread.", { timeout: 30_000 });
    await expect(page.getByTestId("newtab-project")).toHaveCount(0);
    await expect(page.getByText("No project", { exact: true })).toHaveCount(0);
    // This host's home has no T3 Code chats: no import is offered.
    await expect(page.getByTestId("t3-import-offer")).toHaveCount(0);
    await settled(page);
    await capture(`newtab-no-project-${scheme}.png`);
  }

  // T3 Code has chats on the computer: the import is offered beside T3's wording.
  const tab = await scriptedTab({ "cupola.t3import.status": { state: "ready", newChats: 6 } });
  for (const scheme of SCHEMES) {
    await tab.emulateMedia({ colorScheme: scheme });
    await tab.goto("chrome://newtab/");
    await expect(tab.getByTestId("t3-import-offer")).toHaveText("Import 6 chats from T3 Code", { timeout: 30_000 });
    await expect(tab.getByTestId("newtab-no-project")).toContainText("Add a project to start your first thread.");
    await settled(tab);
    await capture(`newtab-no-project-import-${scheme}.png`, tab);
  }
  await tab.close();

  // Add project opens T3's Add project in the app, in this tab.
  const tabs = context.pages().length;
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByTestId("newtab-add-project").click();
  await expect(page).toHaveURL(new RegExp(`^${origin}/index\\.html`), { timeout: 30_000 });
  await expect(page.locator("[data-command-palette]")).toBeVisible({ timeout: 30_000 });
  await capture("app-add-project-light.png");
  expect(context.pages().length).toBe(tabs);
  await page.keyboard.press("Escape");
});

test("the Project, model and permissions menus are T3's, light and dark, beside T3's own", async () => {
  await t3Call(page, "projects.createNew", { name: "notes-project" });
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("chrome://newtab/");
    const project = page.getByTestId("newtab-project");
    await expect(project).toHaveAttribute("aria-label", "Project: notes-project", { timeout: 30_000 });
    await expect(page.getByTestId("newtab-no-project")).toHaveCount(0);
    await settled(page);
    await capture(`newtab-${scheme}.png`);

    // T3's draft Project menu: search, the Project with its icon, Add project; no scratch Project.
    await project.click();
    await expect(page.getByPlaceholder("Search projects...")).toBeFocused({ timeout: 10_000 });
    const options = page.getByRole("option");
    await expect(options).toHaveText([/notes-project$/, "Add project"]);
    await page.keyboard.type("zzz");
    await expect(page.getByText("No matching projects.")).toBeVisible();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await settled(page);
    await capture(`newtab-project-menu-${scheme}.png`);
    await page.keyboard.press("Escape");
    await expect(page.getByPlaceholder("Search projects...")).toHaveCount(0);

    // T3's model picker with its docked effort column and permissions footer.
    await page.locator("[data-chat-composer-footer] button").first().click();
    await expect(page.getByPlaceholder("Search models...")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Effort", { exact: true })).toBeVisible();
    await expect(page.locator("[data-composer-permissions-trigger]")).toHaveText(/Full access/);
    await settled(page);
    await capture(`newtab-model-menu-${scheme}.png`);
    await page.keyboard.press("Escape");
    await expect(page.getByPlaceholder("Search models...")).toHaveCount(0, { timeout: 10_000 });

    // T3's permissions chip in the strip under the composer: the four modes, named with descriptions.
    const chip = page.locator("[data-composer-context-control][aria-label^='Permissions:']");
    await expect(chip).toHaveAttribute("aria-label", "Permissions: Full access");
    await chip.click();
    const modes = page.locator("[data-composer-permissions] [role=menuitemradio]");
    await expect(modes).toHaveCount(4, { timeout: 10_000 });
    await expect(page.locator("[data-composer-permissions]")).toContainText("Allow commands and edits without prompts.");
    await settled(page);
    await capture(`newtab-permissions-menu-${scheme}.png`);
    await page.keyboard.press("Escape");
    // Keyboard, as in T3: Return opens the menu, Left and Right move along the toggle, Return picks.
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(modes).toHaveCount(4, { timeout: 10_000 });
    const focusedMode = () => page.evaluate(() => [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")].indexOf(document.activeElement!));
    await expect.poll(focusedMode, { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
    const from = await focusedMode();
    await page.keyboard.press(from === 3 ? "ArrowLeft" : "ArrowRight");
    const to = from === 3 ? 2 : from + 1;
    await expect.poll(focusedMode, { timeout: 10_000 }).toBe(to);
    await page.keyboard.press("Enter");
    await expect(chip).not.toHaveAttribute("aria-label", "Permissions: Full access", { timeout: 10_000 });
    await chip.click();
    await expect(modes).toHaveCount(4, { timeout: 10_000 });
    await modes.nth(3).click();
    await expect(chip).toHaveAttribute("aria-label", "Permissions: Full access", { timeout: 10_000 });

    // T3's own draft composer and its menus, for comparison.
    await page.goto(`${origin}/index.html`);
    await expect(page.locator("[data-draft-project-trigger]").first()).toBeVisible({ timeout: 30_000 });
    await settled(page);
    await capture(`t3-app-${scheme}.png`);
    await page.locator("[data-draft-project-trigger]").first().click();
    await expect(page.getByPlaceholder("Search projects...")).toBeVisible({ timeout: 10_000 });
    await settled(page);
    await capture(`t3-project-menu-${scheme}.png`);
    await page.keyboard.press("Escape");
    await page.locator("[data-chat-composer-footer] .group\\/model-trigger").first().click();
    await expect(page.getByPlaceholder("Search models...")).toBeVisible({ timeout: 10_000 });
    await settled(page);
    await capture(`t3-model-menu-${scheme}.png`);
    await page.keyboard.press("Escape");
    await expect(page.getByPlaceholder("Search models...")).toHaveCount(0, { timeout: 10_000 });
    await page.locator("[data-composer-context-control][aria-label^='Permissions:']").first().click();
    await expect(page.locator("[data-composer-permissions]")).toBeVisible({ timeout: 10_000 });
    await settled(page);
    await capture(`t3-permissions-menu-${scheme}.png`);
    await page.keyboard.press("Escape");
  }
  await page.emulateMedia({ colorScheme: "light" });
});

interface FamilyThread {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly lineage: { readonly parentThreadId: string | null; readonly sideChat?: boolean };
}

test("recent chats list the chats a person started, once each, at their children's latest activity", async () => {
  FS.mkdirSync(recentEvidenceDir, { recursive: true });
  await page.goto(`${origin}/index.html`);
  const replayModel = async () => {
    const config = await t3Call<{ providers: ReadonlyArray<{ instanceId: string; models: ReadonlyArray<{ slug: string }> }> }>(
      page,
      "server.getConfig",
      {},
    );
    return config.providers.find((provider) => provider.instanceId === "devReplay")?.models[0]?.slug ?? null;
  };
  await expect.poll(replayModel, { timeout: 60_000 }).not.toBeNull();
  const replay = (await replayModel())!;
  const projects = await ask<{ ok: boolean; projects?: ReadonlyArray<{ id: string; title: string }> }>(page, {
    t: "cupola.composer.options",
  });
  const projectId = projects.projects!.find((project) => project.title === "notes-project")!.id;
  // "Meeting notes" starts with no message: a replay turn finishing after the side chat would
  // otherwise make it the newest activity and flip the order this test checks.
  const launch = (title: string, withMessage = true) =>
    t3Call<{ threadId: string }>(page, "orchestration.launchThread", {
      commandId: crypto.randomUUID(),
      projectId,
      title,
      generateTitle: false,
      modelSelection: { instanceId: "devReplay", model: replay },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      ...(withMessage ? { initialMessage: { messageId: crypto.randomUUID(), text: title, attachments: [] } } : {}),
    });
  const release = await launch("Release checklist");
  await launch("Meeting notes", false);
  const done = await launch("Settled checklist", false);
  await t3Call(page, "orchestration.dispatchCommand", {
    type: "thread.settle",
    commandId: crypto.randomUUID(),
    threadId: done.threadId,
  });
  // A side chat of the first chat, after the second: T3 shows it only inside its parent.
  await t3Call(page, "orchestration.dispatchCommand", {
    type: "thread.fork",
    commandId: crypto.randomUUID(),
    createdBy: "user",
    creationSource: "web",
    sourceThreadId: release.threadId,
    targetThreadId: crypto.randomUUID(),
    sourcePoint: { type: "latest_stable" },
    sideChat: true,
    title: "Verify E-01 Duo simulator display",
  });

  type Recent = ReadonlyArray<{ id: string; title: string; updatedAt: string }>;
  // The first chat is listed once, first, at the latest activity in its family (the side chat's).
  await expect
    .poll(
      async () => {
        const [{ chats }, family] = await Promise.all([
          ask<{ chats: Recent }>(page, { t: "cupola.chats.recent", query: "", limit: 8 }),
          t3Call<{ threads: ReadonlyArray<FamilyThread> }>(page, "orchestration.getThreadFamily", { threadId: release.threadId }),
        ]);
        const side = family.threads.find((thread) => thread.lineage.sideChat === true);
        const latest = family.threads.map((thread) => thread.updatedAt).toSorted().at(-1);
        return {
          titles: chats.map((chat) => chat.title),
          firstAtFamilyLatest: chats[0]?.id === release.threadId && chats[0]?.updatedAt === latest,
          sideChatInFamily: side?.lineage.parentThreadId === release.threadId,
        };
      },
      { timeout: 60_000 },
    )
    .toEqual({
      titles: ["Release checklist", "Meeting notes"],
      firstAtFamilyLatest: true,
      sideChatInFamily: true,
    });

  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("chrome://newtab/");
    const rows = page.getByTestId("newtab-recent");
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    await expect(rows.nth(0)).toContainText("Release checklist");
    await expect(rows.nth(1)).toContainText("Meeting notes");
    await expect(page.getByText("Verify E-01 Duo simulator display")).toHaveCount(0);
    await expect(page.getByText("Settled checklist")).toHaveCount(0);
    await settled(page);
    await page.screenshot({ path: Path.join(recentEvidenceDir, `newtab-recent-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
});

test("gear bottom left; Gmail, Images and Google's apps top right, no account avatar", async () => {
  FS.mkdirSync(linksEvidenceDir, { recursive: true });
  const viewport = page.viewportSize()!;
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-project")).toBeVisible({ timeout: 30_000 });

  // The gear, in the bottom-left corner.
  const gear = (await page.getByTestId("newtab-settings").boundingBox())!;
  expect(gear.x).toBeLessThan(40);
  expect(viewport.height - (gear.y + gear.height)).toBeLessThan(40);

  // Top right: Gmail, Images, then the apps button, in that order, in the top-right corner.
  const gmail = page.getByTestId("newtab-gmail");
  const images = page.getByTestId("newtab-images");
  const apps = page.getByTestId("newtab-apps");
  await expect(gmail).toHaveAttribute("href", "https://mail.google.com");
  await expect(images).toHaveAttribute("href", "https://images.google.com");
  await expect(apps).toHaveAccessibleName("Google apps");
  const [g, i, a] = (await Promise.all([gmail, images, apps].map((link) => link.boundingBox()))).map((box) => box!) as [
    { x: number; y: number; width: number; height: number },
    { x: number; y: number; width: number; height: number },
    { x: number; y: number; width: number; height: number },
  ];
  expect(g.x).toBeLessThan(i.x);
  expect(i.x).toBeLessThan(a.x);
  expect(viewport.width - (a.x + a.width)).toBeLessThan(40);
  for (const box of [g, i, a]) expect(box.y).toBeLessThan(40);
  // No account avatar, and no way to read the Chrome profile: the page has no chrome.identity.
  await expect(page.getByTestId("newtab-profile")).toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as unknown as { chrome?: { identity?: unknown } }).chrome?.identity === undefined)).toBe(true);

  // Keyboard: the top links come just before the Cupola mark in tab order (Shift-Tab from the mark
  // reaches the apps button, Images, then Gmail); Tab walks back; Return opens the grid.
  await page.getByTestId("newtab-home").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(apps).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(images).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(gmail).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(images).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(apps).toBeFocused();
  await page.keyboard.press("Enter");
  const grid = page.getByTestId("newtab-apps-grid");
  await expect(grid).toBeVisible({ timeout: 10_000 });
  const tiles = grid.getByTestId("newtab-app");
  await expect(tiles).toHaveText(["Search", "Gmail", "Drive", "Docs", "Calendar", "YouTube", "Maps", "Photos", "Meet"]);
  const hrefs = await tiles.evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).getAttribute("href")));
  expect(hrefs).toEqual([
    "https://www.google.com",
    "https://mail.google.com",
    "https://drive.google.com",
    "https://docs.google.com",
    "https://calendar.google.com",
    "https://www.youtube.com",
    "https://maps.google.com",
    "https://photos.google.com",
    "https://meet.google.com",
  ]);
  // Ordinary links in this tab: no target, no frame.
  expect(await tiles.evaluateAll((links) => links.filter((link) => link.hasAttribute("target")).length)).toBe(0);
  expect(await page.locator("iframe").count()).toBe(0);
  // Three columns and three rows, once the grid has finished opening (measured mid-animation in 402 ms
  // on Boat, 2026-11-23, its tiles still stood at four different x positions).
  const tileGrid = async (): Promise<string> => {
    const boxes = await Promise.all((await tiles.all()).map(async (tile) => (await tile.boundingBox())!));
    return `${new Set(boxes.map((box) => Math.round(box.x))).size} columns, ${new Set(boxes.map((box) => Math.round(box.y))).size} rows`;
  };
  await expect.poll(tileGrid, { timeout: 10_000 }).toBe("3 columns, 3 rows");
  // Focus moves into the grid; Tab walks its links; Escape closes it and returns to the button.
  await page.keyboard.press("Tab");
  await expect.poll(() => tiles.evaluateAll((links) => links.findIndex((link) => link === document.activeElement)), { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
  await page.keyboard.press("Escape");
  await expect(grid).toHaveCount(0, { timeout: 10_000 });
  await expect(apps).toBeFocused();

  // Captures, light and dark: the top right ends at the apps button.
  const tab = await context.newPage();
  tab.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  for (const scheme of SCHEMES) {
    await tab.emulateMedia({ colorScheme: scheme });
    await tab.goto("chrome://newtab/");
    await expect(tab.getByTestId("newtab-project")).toBeVisible({ timeout: 30_000 });
    await expect(tab.getByTestId("newtab-profile")).toHaveCount(0);
    await settled(tab);
    await tab.screenshot({ path: Path.join(linksEvidenceDir, `newtab-${scheme}.png`) });
    await tab.getByTestId("newtab-apps").click();
    await expect(tab.getByTestId("newtab-apps-grid")).toBeVisible({ timeout: 10_000 });
    await settled(tab);
    await tab.screenshot({ path: Path.join(linksEvidenceDir, `newtab-apps-${scheme}.png`) });
    await tab.keyboard.press("Escape");
    await expect(tab.getByTestId("newtab-apps-grid")).toHaveCount(0, { timeout: 10_000 });
  }

  // A grid link opens its app in this tab.
  const tabs = context.pages().length;
  await tab.route("https://drive.google.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>Drive</title>" }));
  await tab.getByTestId("newtab-apps").click();
  await tab.getByTestId("newtab-apps-grid").getByText("Drive", { exact: true }).click();
  await expect(tab).toHaveURL(/^https:\/\/drive\.google\.com\/?$/, { timeout: 30_000 });
  expect(context.pages().length).toBe(tabs);
  await tab.close();
});

test("the gear opens Settings in the same tab", async () => {
  await page.goto("chrome://newtab/");
  const tabs = context.pages().length;
  await page.getByTestId("newtab-settings").click();
  await expect(page).toHaveURL(`${origin}/index.html#/settings`, { timeout: 30_000 });
  await expect(page.getByText("General", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  expect(context.pages().length).toBe(tabs);
  await capture("gear-settings-light.png");
});

test("the Cupola mark opens the chats in the same tab, not a new one", async () => {
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-project")).toBeVisible({ timeout: 30_000 });
  const tabs = context.pages().length;
  await page.getByTestId("newtab-home").click();
  await expect(page).toHaveURL(`${origin}/index.html`, { timeout: 30_000 });
  await expect(page.locator("[data-draft-project-trigger]").first()).toBeVisible({ timeout: 30_000 });
  expect(context.pages().length).toBe(tabs);
  await capture("mark-chats-light.png");
});

test("a new tab opened while the worker redials shows no stale outage line once connected", async () => {
  test.setTimeout(300_000);
  FS.mkdirSync(staleEvidenceDir, { recursive: true });
  const quiet = await context.newPage();
  await quiet.goto(`${origin}/pair.html`);
  await page.goto("about:blank");

  // 1. The computer stops, and comes back on the default port (its key and data: the same
  //    computer) while Chrome had put the worker to sleep. The new tab wakes the worker: its first
  //    dial (the old port) fails, then it finds the computer at the default port and connects,
  //    with no outage phase in between.
  await host.stop();
  await expect.poll(() => linkPhase(quiet), { timeout: 60_000 }).not.toBe("connected");
  host = await startTsHost({ ...ownFolders(), port: defaultStandIn });
  await stopWorker(quiet);
  const woke = await context.newPage();
  woke.on("console", (message) => pageLog.push(`woke: ${message.type()}: ${message.text()}`));
  await woke.goto("chrome://newtab/");
  await expect.poll(() => linkPhase(woke), { timeout: 60_000 }).toBe("connected");
  // Whatever the page settles on (the composer's Project, or a line), captured before it is judged.
  await expect(woke.getByTestId("newtab-project").or(woke.getByText(NOT_RUNNING))).toBeVisible({ timeout: 30_000 });
  await woke.screenshot({ path: Path.join(staleEvidenceDir, "moved-after-connect.png") });
  await expect(woke.getByTestId("newtab-project")).toHaveAttribute("aria-label", "Project: notes-project", { timeout: 30_000 });
  await expect(woke.getByText(NOT_RUNNING)).toHaveCount(0);
  await expect(woke.getByTestId("newtab-recent").first()).toBeVisible({ timeout: 30_000 });
  await woke.close();

  // 2. The owner's case: the worker wakes while the computer answers late (frozen past the
  //    handshake's 10 s), so the new tab opens during the redial; then it answers.
  process.kill(host.pid, "SIGSTOP");
  let frozen = true;
  try {
    await stopWorker(quiet);
    const late = await context.newPage();
    late.on("console", (message) => pageLog.push(`late: ${message.type()}: ${message.text()}`));
    await late.goto("chrome://newtab/");
    await expect(late.locator("#newtab-keys")).toBeVisible({ timeout: 30_000 });
    // While away, only the reconnect banner speaks about the outage, with its action.
    await expect(late.getByTestId("reconnect-banner")).toHaveText(NOT_RUNNING, { timeout: 30_000 });
    await expect(late.getByText(NOT_RUNNING)).toHaveCount(1);
    await late.screenshot({ path: Path.join(staleEvidenceDir, "late-during-redial.png") });
    process.kill(host.pid, "SIGCONT");
    frozen = false;
    await expect.poll(() => linkPhase(late), { timeout: 60_000 }).toBe("connected");
    await expect(late.getByTestId("newtab-project")).toHaveAttribute("aria-label", "Project: notes-project", { timeout: 30_000 });
    await expect(late.getByTestId("reconnect-banner")).toHaveCount(0);
    await expect(late.getByText(NOT_RUNNING)).toHaveCount(0);
    await late.screenshot({ path: Path.join(staleEvidenceDir, "late-after-connect.png") });
    await late.close();
  } finally {
    if (frozen) process.kill(host.pid, "SIGCONT");
  }
  await quiet.close();
});
