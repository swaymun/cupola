/**
 * The chat list after chats came in from T3 Code: a person sees their Projects, each with its
 * chats, and their settled chats without opening anything (extension/src/app/sidebarDefaults.ts).
 * Against a real host (tsHost.ts) and a T3 Code home upstream T3 made itself
 * (clients/t3/cupola/migrate/test/support/t3home-cli.ts: a Codex chat and a Claude chat, one
 * Project each; no model).
 *
 * 1. The import brings both chats. They last ran long ago, so T3 lists them as settled: they are
 *    on the page all the same, in the Settled shelf, which starts open.
 * 2. One chat is taken up again (not settled any more). The list is grouped by Project: its
 *    Project's folder with the chat under it, above the shelf.
 * 3. The person closes the shelf. After a reload it is still closed: Cupola's starting view is
 *    applied once, and their own choice stands.
 *
 * 4. A chat started on a paired phone (W18-PAR-THREAD-VISIBILITY) is in the sidebar and the new
 *    tab's recent chats within 10 s: with both open, after a reload (the Projects and the Chats
 *    layouts), after Chrome stopped the worker, and in a Project the sidebar had no folder for.
 *
 * Captures go to .local/evidence/FIX-CHATS-IMPORT/ui/ and .local/evidence/W18-PAR-THREAD-VISIBILITY/ui/.
 */
import { spawn, spawnSync } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, t3Dir, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/FIX-CHATS-IMPORT/ui");
const MIGRATE = Path.join(t3Dir, "cupola/migrate");
const T3HOME_CLI = Path.join(MIGRATE, "test/support/t3home-cli.ts");

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

interface Chat {
  readonly threadId: string;
  readonly project: string;
}

const personHome = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-sidebar-home-"));
let host: TsHost | undefined;
let context: BrowserContext | undefined;
let profile = "";
let page: Page;
let chats: ReadonlyArray<Chat> = [];
const pageLog: Array<string> = [];

/** The list from top to bottom: Project folders (by name), chat rows (by thread id) and the Settled shelf's header. */
const readList = () =>
  page.evaluate(
    (projects) =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="sidebar-project-folder"], [data-thread-item], [data-testid="sidebar-settled-header"]',
        ),
      ).map((row) => {
        if (row.dataset.threadItem !== undefined) return `chat ${row.dataset.threadItem.slice(row.dataset.threadItem.indexOf(":") + 1)}`;
        if (row.dataset.testid === "sidebar-settled-header") return "settled";
        // A folder's row is its Project's monogram and name.
        const lines = row.innerText.split("\n").map((line) => line.trim());
        return `folder ${projects.find((name) => lines.includes(name)) ?? lines.join(" / ")}`;
      }),
    chats.map((chat) => chat.project),
  );

/** One T3 call over the app page's own link socket, as t3-host.spec.ts sets up a host. */
async function t3Call<T>(tag: string, payload: unknown): Promise<T> {
  return page.evaluate(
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
  // T3 Code's home on this "computer": two Projects, one chat each.
  const built = spawnSync(
    hostNode(),
    [T3HOME_CLI, "build", Path.join(personHome, ".t3"), "multi_turn/codex", "multi_turn/claudeAgent"],
    { cwd: MIGRATE, encoding: "utf8", timeout: 120_000, env: { ...process.env, HOME: personHome } },
  );
  expect(built.status, `${built.stdout}\n${built.stderr}`).toBe(0);
  const home = JSON.parse(built.stdout.slice(built.stdout.lastIndexOf("T3HOME ") + "T3HOME ".length)) as {
    readonly projects: ReadonlyArray<{ readonly projectId: string; readonly title: string }>;
    readonly threads: ReadonlyArray<{ readonly threadId: string; readonly projectId: string }>;
  };
  const titleOf = new Map(home.projects.map((project) => [project.projectId, project.title]));
  chats = home.threads.map((thread) => ({ threadId: thread.threadId, project: titleOf.get(thread.projectId) ?? "" }));
  expect(chats.map((chat) => chat.project).sort()).toEqual(["Garden planner", "Recipe box"]);

  host = await startTsHost({ home: personHome });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-sidebar-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => pageLog.push(`uncaught: ${error.stack ?? error.message}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  console.log(`the list: ${JSON.stringify(await readList().catch(() => null))}`);
  await page?.screenshot({ path: Path.join(evidenceDir, "sidebar-failure.png") }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile !== "") FS.rmSync(profile, { recursive: true, force: true });
  FS.rmSync(personHome, { recursive: true, force: true });
});

test("imported chats are on the page without opening anything: the Settled shelf starts open", async () => {
  expect(await host!.api("POST", "/api/v1/t3-code/import", {})).toMatchObject({ state: "running" });
  await expect
    .poll(() => host!.api<{ state: string }>("GET", "/api/v1/t3-code/import"), { timeout: 60_000 })
    .toEqual({ state: "done", imported: 2, updated: 0, skipped: 0, runningChats: 0 });

  await page.goto(`${origin}/index.html`);
  // Both chats last ran long ago, so T3 lists them as settled, as it does most chats a person brings in.
  const toggle = page.getByTestId("sidebar-settled-shelf-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true", { timeout: 30_000 });
  await expect(toggle).toContainText("Settled");
  await expect(page.locator("[data-thread-item]")).toHaveCount(2);
  const list = await readList();
  expect(list[0]).toBe("settled");
  expect(list.slice(1).sort()).toEqual(chats.map((chat) => `chat ${chat.threadId}`).sort());
  await page.screenshot({ path: Path.join(evidenceDir, "sidebar-settled-open.png") });
});

test("a chat the person takes up again shows under its Project's folder", async () => {
  const active = chats.find((chat) => chat.project === "Garden planner")!;
  const settled = chats.find((chat) => chat.project === "Recipe box")!;
  await t3Call("orchestration.dispatchCommand", {
    type: "thread.unsettle",
    commandId: `test:unsettle:${active.threadId}`,
    threadId: active.threadId,
    reason: "user",
  });
  // The list is grouped by Project: the folder, its chat under it, then the shelf with the other chat.
  await expect.poll(readList, { timeout: 30_000 }).toEqual([
    `folder ${active.project}`,
    `chat ${active.threadId}`,
    "settled",
    `chat ${settled.threadId}`,
  ]);
  await page.screenshot({ path: Path.join(evidenceDir, "sidebar-projects.png") });
});

test("closing the shelf is the person's choice: it stays closed after a reload", async () => {
  const settled = chats.find((chat) => chat.project === "Recipe box")!;
  const toggle = page.getByTestId("sidebar-settled-shelf-toggle");
  // By keyboard: in this headless browser a mouse click on the shelf's header does not reach it.
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(`[data-thread-item$=":${settled.threadId}"]`)).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("sidebar-project-folder")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId("sidebar-settled-shelf-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(`[data-thread-item$=":${settled.threadId}"]`)).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------------
// A chat started on the phone (W18-PAR-THREAD-VISIBILITY). The phone is a phone-kind device paired
// with this host (clients/t3/cupola/modules/t3-socket/test/phoneChat.ts: the phone half of that
// module's live.test.ts) that starts a chat through the sealed channel and `t3.socket` only:
// `thread.create` with creationSource "mobile", then `message.dispatch` (T3's replay agent, no
// model). Each chat must reach the sidebar and the new tab's recent chats within 10 s.

const PHONE_CLI = Path.join(t3Dir, "cupola/modules/t3-socket/test/phoneChat.ts");
const SEEN_MS = 10_000;
const phoneState = Path.join(personHome, "phone.json");
const phoneEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-PAR-THREAD-VISIBILITY/ui");
let replay = { instanceId: "devReplay", model: "" };

/** The phone starts a chat in `projectId` and says its thread id. */
async function phoneChat(projectId: string, title: string): Promise<string> {
  const request = {
    port: host!.port,
    origin: host!.publicOrigin,
    capability: host!.capability,
    dataDir: host!.dataDir,
    projectId,
    title,
    ...replay,
  };
  const { status, stdout, stderr } = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(hostNode(), [PHONE_CLI, phoneState, JSON.stringify(request)], {
      cwd: Path.dirname(PHONE_CLI),
      env: { ...process.env, HOME: personHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout: out, stderr: err });
    });
  });
  expect(status, `the phone:\n${stdout}\n${stderr}`).toBe(0);
  const result = JSON.parse(stdout.slice(stdout.lastIndexOf("PHONECHAT ") + "PHONECHAT ".length)) as { threadId: string; deviceKind: string };
  expect(result.deviceKind).toBe("phone");
  return result.threadId;
}

const projectIdOf = async (title: string): Promise<string> => {
  const read = () =>
    page.evaluate(
      () => chrome.runtime.sendMessage({ t: "cupola.composer.options" }) as Promise<{ projects?: ReadonlyArray<{ id: string; title: string }> }>,
    );
  await expect.poll(async () => (await read()).projects?.some((project) => project.title === title), { timeout: 30_000 }).toBe(true);
  return (await read()).projects!.find((project) => project.title === title)!.id;
};

const sidebarRow = (target: Page, threadId: string) => target.locator(`[data-thread-item$=":${threadId}"]`);

/**
 * The phone's chat is in the sidebar as a person sees it within 10 s: the row is visible and not
 * faded (`toBeVisible` ignores opacity; the list fades rows in, and a capture mid-fade looked empty).
 */
async function inSidebar(target: Page, threadId: string): Promise<void> {
  await expect(sidebarRow(target, threadId)).toBeVisible({ timeout: SEEN_MS });
  const opacity = () =>
    sidebarRow(target, threadId).evaluate((row) => {
      let shown = 1;
      for (let at: Element | null = row; at !== null; at = at.parentElement) shown *= Number(getComputedStyle(at).opacity);
      return shown;
    });
  await expect.poll(opacity, { timeout: SEEN_MS }).toBeGreaterThan(0.9);
}

/** Every running animation finished, before a capture. */
const settled = (target: Page) =>
  target.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
  });
const recentRow = (target: Page, title: string) => target.getByTestId("newtab-recent").filter({ hasText: title });

/** T3's sidebar layout: grouped by Project (Cupola's start, "Projects") or one list ("Chats"). */
async function useLayout(target: Page, grouped: boolean): Promise<void> {
  await target.evaluate((grouped) => {
    const key = "t3code:client-settings:v1";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...settings, boringSidebarEnabled: grouped }));
  }, grouped);
  await target.reload();
  await expect(target.getByTestId("sidebar-project-folder").first()).toBeVisible({ visible: grouped, timeout: 30_000 });
}

/** What Chrome does to an extension's worker it decides to stop after it was idle. */
async function stopWorker(target: Page): Promise<void> {
  const devtools = await context!.newCDPSession(target);
  await devtools.send("ServiceWorker.enable");
  await devtools.send("ServiceWorker.stopAllWorkers");
  await devtools.detach();
}

test.describe("a chat started on the phone", () => {
  let newTab: Page;
  let garden = "";
  const made: Array<{ threadId: string; title: string }> = [];

  test.beforeAll(async () => {
    FS.mkdirSync(phoneEvidenceDir, { recursive: true });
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
    const replayModel = async () =>
      (await t3Call<{ providers: ReadonlyArray<{ instanceId: string; models: ReadonlyArray<{ slug: string }> }> }>("server.getConfig", {}))
        .providers.find((provider) => provider.instanceId === "devReplay")?.models[0]?.slug ?? null;
    await expect.poll(replayModel, { timeout: 60_000 }).not.toBeNull();
    replay = { instanceId: "devReplay", model: (await replayModel())! };
    garden = await projectIdOf("Garden planner");
    newTab = await context!.newPage();
    newTab.on("console", (message) => pageLog.push(`newtab: ${message.type()}: ${message.text()}`));
    await newTab.goto("chrome://newtab/");
    await expect(newTab.getByTestId("newtab-project")).toBeVisible({ timeout: 30_000 });
  });

  test.afterEach(async ({}, info) => {
    if (info.status === info.expectedStatus) return;
    await newTab?.screenshot({ path: Path.join(phoneEvidenceDir, "newtab-failure.png") }).catch(() => {});
    await page?.screenshot({ path: Path.join(phoneEvidenceDir, "sidebar-failure.png") }).catch(() => {});
  });

  test("with the chats and the new tab open, it shows in both within 10 s", async () => {
    await page.goto(`${origin}/index.html`);
    await expect(page.getByTestId("sidebar-project-folder").first()).toBeVisible({ timeout: 30_000 });
    const title = "Phone chat while open";
    const threadId = await phoneChat(garden, title);
    made.push({ threadId, title });
    await inSidebar(page, threadId);
    // Under its Project's folder, in the grouped list.
    expect((await readList()).slice(0, 2)).toContain(`chat ${threadId}`);
    await expect(recentRow(newTab, title)).toBeVisible({ timeout: SEEN_MS });
    await settled(page);
    await page.screenshot({ path: Path.join(phoneEvidenceDir, "sidebar-projects-open.png") });
    await settled(newTab);
    await newTab.screenshot({ path: Path.join(phoneEvidenceDir, "newtab-open.png") });
  });

  test("after a reload, in the Projects and the Chats layouts", async () => {
    const title = "Phone chat before reload";
    const threadId = await phoneChat(garden, title);
    made.push({ threadId, title });
    await page.reload();
    await newTab.reload();
    for (const chat of made) await inSidebar(page, chat.threadId);
    for (const chat of made) await expect(recentRow(newTab, chat.title)).toBeVisible({ timeout: SEEN_MS });

    // T3's one-list layout ("Chats"): the phone's chats are rows there too, and a new one arrives live.
    await useLayout(page, false);
    for (const chat of made) await inSidebar(page, chat.threadId);
    const live = "Phone chat in the Chats layout";
    const liveId = await phoneChat(garden, live);
    made.push({ threadId: liveId, title: live });
    await inSidebar(page, liveId);
    await expect(recentRow(newTab, live)).toBeVisible({ timeout: SEEN_MS });
    await settled(page);
    await page.screenshot({ path: Path.join(phoneEvidenceDir, "sidebar-chats-layout.png") });
    await useLayout(page, true);
    for (const chat of made) await inSidebar(page, chat.threadId);
  });

  test("after the worker was stopped, as Chrome stops an idle one", async () => {
    // Started while the worker is stopped: the open pages and a new tab must still show it.
    await stopWorker(page);
    const title = "Phone chat while the worker slept";
    const threadId = await phoneChat(garden, title);
    made.push({ threadId, title });
    await inSidebar(page, threadId);
    await expect(recentRow(newTab, title)).toBeVisible({ timeout: SEEN_MS });
    const fresh = await context!.newPage();
    await fresh.goto("chrome://newtab/");
    await expect(recentRow(fresh, title)).toBeVisible({ timeout: SEEN_MS });
    await fresh.close();

    // Every Cupola page closed, the worker stopped, then the phone's chat: the next page opened shows it.
    await page.goto("about:blank");
    await newTab.goto("about:blank");
    await stopWorker(page);
    const asleep = "Phone chat with no Cupola page open";
    const asleepId = await phoneChat(garden, asleep);
    made.push({ threadId: asleepId, title: asleep });
    await newTab.goto("chrome://newtab/");
    await expect(recentRow(newTab, asleep)).toBeVisible({ timeout: SEEN_MS });
    await page.goto(`${origin}/index.html`);
    await inSidebar(page, asleepId);
    await settled(newTab);
    await newTab.screenshot({ path: Path.join(phoneEvidenceDir, "newtab-after-worker-stop.png") });
  });

  test("in a Project the sidebar has no folder for yet, it brings its folder", async () => {
    const name = "Phone project";
    await t3Call("projects.createNew", { name });
    const projectId = await projectIdOf(name);
    const folder = page.getByTestId("sidebar-project-folder").filter({ hasText: name });
    const before = await folder.count();
    const title = "Phone chat in a new Project";
    const threadId = await phoneChat(projectId, title);
    await expect(folder).toHaveCount(1, { timeout: SEEN_MS });
    await inSidebar(page, threadId);
    const list = await readList();
    const at = list.findIndex((row) => row === `chat ${threadId}`);
    expect(list.slice(0, at).some((row) => row.startsWith("folder") && row.includes(name)), JSON.stringify({ before, list })).toBe(true);
    await expect(recentRow(newTab, title)).toBeVisible({ timeout: SEEN_MS });
    await settled(page);
    await page.screenshot({ path: Path.join(phoneEvidenceDir, "sidebar-new-project.png") });
    await settled(newTab);
    await newTab.screenshot({ path: Path.join(phoneEvidenceDir, "newtab-new-project.png") });
  });
});
