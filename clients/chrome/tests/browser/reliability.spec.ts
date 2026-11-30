/**
 * The worker's reliability against a throwaway Cupola host (tsHost.ts) with T3's replay agent (no
 * model), in order:
 *
 * 1. Tabs' T3 sockets follow the connection through the runtime's state changes, with no timer
 *    (the worker used to run one 1 s interval per open T3 socket).
 * 2. The address bar's and the new tab's reads share the worker's one kept shell: ten keystrokes'
 *    worth of recent-chats questions open no T3 socket and download no snapshot; a change on the
 *    computer reaches the next answer without one either.
 * 3. The toolbar button counts a chat waiting for approval, and clears when it is answered.
 * 4. While a Cupola tab is focused the computer is told `foreground`; another tab, `background`.
 * 5. The pairing page and the moving-chats banner stop asking once there is nothing to wait for,
 *    and ask again only when the worker says the connection changed.
 * 6. Settings → About's Check again asks the computer past the worker's minute-long answer.
 * 7. A host that stops answering on an open socket (frozen, as after a sleep) is noticed by the
 *    liveness check, and the connection comes back when the host does.
 *
 * Headed under a display when there is one (the toolbar capture needs a window); captures go to
 * .local/evidence/W18-CHROME-RELIABILITY/ui/.
 */
import { execFileSync } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { LINK_PHASE_KEY, LINK_STATE_REQUEST, type LinkStateReport } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { asThisRelease, hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RELIABILITY/ui");
const PROJECT = "reliability-project";
const headed = process.platform === "linux" && (process.env.DISPLAY ?? "") !== "";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let host: TsHost;
let context: BrowserContext;
let worker: Worker;
let page: Page;
let profile: string;
const pageLog: Array<string> = [];

const capture = (name: string, target: Page = page) => target.screenshot({ path: Path.join(evidenceDir, name) });

const linkState = (target: Page = page): Promise<LinkStateReport> =>
  target.evaluate((request) => chrome.runtime.sendMessage(request) as Promise<LinkStateReport>, LINK_STATE_REQUEST);

const ask = <T>(target: Page, message: object): Promise<T> =>
  target.evaluate((value) => chrome.runtime.sendMessage(value) as Promise<T>, message);

/** One T3 call from an app page over its own link socket (the sealed channel's `t3.socket`). */
async function t3Call<T>(target: Page, tag: string, payload: unknown): Promise<T> {
  return target.evaluate(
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

/** Counts the control messages a page sends, by `t` (installed before the page's own scripts). */
async function countAsks(target: Page): Promise<void> {
  await target.addInitScript(() => {
    const counts: Record<string, number> = {};
    (globalThis as { __asks?: Record<string, number> }).__asks = counts;
    const send = chrome.runtime.sendMessage.bind(chrome.runtime) as (message: unknown) => Promise<unknown>;
    (chrome.runtime as { sendMessage: unknown }).sendMessage = (message: unknown) => {
      const t = typeof message === "object" && message !== null ? String((message as { t?: unknown }).t) : String(message);
      const fresh = typeof message === "object" && message !== null && (message as { fresh?: unknown }).fresh === true;
      counts[fresh ? `${t}+fresh` : t] = (counts[fresh ? `${t}+fresh` : t] ?? 0) + 1;
      return send(message);
    };
  });
}
const asks = (target: Page): Promise<Record<string, number>> =>
  target.evaluate(() => ({ ...(globalThis as { __asks?: Record<string, number> }).__asks }));

/** The worker's intervals that are running now, by period (installed before any tab opens a socket). */
const runningIntervals = (): Promise<Array<number>> =>
  worker.evaluate(() => [...((globalThis as { __intervals?: Map<unknown, number> }).__intervals ?? new Map()).values()]);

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
  // A release, not a source checkout, so About has a version to check (update.spec.ts does the same).
  host = await startTsHost({ env: asThisRelease() });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-reliability-"));
  // The extension's button pinned in this throwaway profile's toolbar, where its badge shows.
  FS.mkdirSync(Path.join(profile, "Default"), { recursive: true });
  FS.writeFileSync(Path.join(profile, "Default", "Preferences"), JSON.stringify({ extensions: { pinned_extensions: [EXTENSION_ID] } }));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: !headed,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  // Every interval the worker starts from now on, until it is cleared.
  await worker.evaluate(() => {
    const running = new Map<unknown, number>();
    (globalThis as { __intervals?: Map<unknown, number> }).__intervals = running;
    const start = globalThis.setInterval;
    const stop = globalThis.clearInterval;
    (globalThis as { setInterval: unknown }).setInterval = (handler: () => void, ms?: number, ...rest: Array<unknown>) => {
      const id = start(handler, ms, ...rest);
      running.set(id, ms ?? 0);
      return id;
    };
    (globalThis as { clearInterval: unknown }).clearInterval = (id: Parameters<typeof clearInterval>[0]) => {
      running.delete(id);
      stop(id);
    };
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  await t3Call(page, "projects.createNew", { name: PROJECT });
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
  console.log(`link state: ${JSON.stringify(await linkState().catch(() => null))}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("tabs' T3 sockets run no timer in the worker: the connection's changes reach them", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  // The app page holds T3 sockets of its own, each listening to the connection.
  const state = await linkState();
  expect(state.phase).toBe("connected");
  expect(state.t3SocketsOpened).toBeGreaterThan(0);
  expect(await runningIntervals()).toEqual([]);
});

test("ten address-bar keystrokes open no T3 socket and download no snapshot; a change still arrives", async () => {
  const before = await linkState();
  expect(before.shell).not.toBeNull();
  const typed = "reliability";
  // What the address bar asks per keystroke (omnibox.ts): the pairing, then recent chats for the text.
  for (let length = 1; length <= 10; length += 1) {
    await ask(page, { t: "cupola.pair.status" });
    await ask(page, { t: "cupola.chats.recent", query: typed.slice(0, length), limit: 5 });
  }
  // And a new tab: its agents and Projects with its recent chats.
  await ask(page, { t: "cupola.composer.options" });
  const after = await linkState();
  const measured = {
    t3SocketsOpened: after.t3SocketsOpened - before.t3SocketsOpened,
    shellSockets: after.shell!.sockets - before.shell!.sockets,
    shellSnapshots: after.shell!.shellSnapshots - before.shell!.shellSnapshots,
    configReads: after.shell!.configReads - before.shell!.configReads,
  };
  console.log(`10 keystrokes + 1 new tab: ${JSON.stringify(measured)}`);
  // The shell is followed from the moment the computer connected; the config is read on the first
  // keystroke that needs it, then kept until the computer says it changed.
  expect(measured).toMatchObject({ t3SocketsOpened: 0, shellSockets: 0, shellSnapshots: 0 });
  expect(measured.configReads).toBeLessThanOrEqual(1);

  // A Project added on the computer reaches the new tab's next answer, from the live shell.
  await t3Call(page, "projects.createNew", { name: "added-later" });
  await expect
    .poll(async () => (await ask<{ ok: boolean; projects?: Array<{ title: string }> }>(page, { t: "cupola.composer.options" })).projects?.map((project) => project.title), { timeout: 15_000 })
    .toContain("added-later");
  const changed = await linkState();
  expect(changed.shell!.shellSnapshots).toBe(after.shell!.shellSnapshots);
  expect(changed.shell!.shellChanges).toBeGreaterThan(after.shell!.shellChanges);
});

test("the toolbar button counts a chat waiting for approval, and clears once it is answered", async () => {
  const badge = () => page.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}) }));
  expect(await badge()).toEqual({ text: "", title: "Cupola" });

  await draftWith("Write approval");
  const chip = page.locator("[data-composer-context-control][aria-label^='Permissions:']").first();
  await chip.click();
  await page.locator("[data-composer-permissions] [role=menuitemradio]").first().click();
  await expect(chip).toHaveAttribute("aria-label", "Permissions: Supervised", { timeout: 10_000 });
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type("Write the probe file");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Waiting for approval")).toBeVisible({ timeout: 60_000 });

  await expect.poll(badge, { timeout: 15_000 }).toEqual({ text: "1", title: "Cupola: 1 chat is waiting for your answer" });
  expect((await linkState()).pendingApprovals).toBe(1);
  await capture("badge-approval-page.png");
  if (headed) {
    // The window's toolbar, with the extension's button pinned: the screen as a person sees it.
    execFileSync("import", ["-display", process.env.DISPLAY!, "-window", "root", Path.join(evidenceDir, "badge-approval-toolbar.png")]);
  }

  await page.getByRole("button", { name: "Approve", exact: true }).first().click();
  await expect(page.getByText("Waiting for approval")).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(badge, { timeout: 15_000 }).toEqual({ text: "", title: "Cupola" });
});

test("a focused Cupola tab tells the computer foreground; another tab, background", async () => {
  await page.goto(`${origin}/index.html`);
  await page.bringToFront();
  await expect
    .poll(async () => (await linkState()).presence, { timeout: 15_000 })
    .toMatchObject({ state: "foreground", status: 200 });

  const other = await context.newPage();
  await other.goto("about:blank");
  await other.bringToFront();
  await expect
    .poll(async () => (await linkState()).presence, { timeout: 15_000 })
    .toMatchObject({ state: "background", status: 200 });
  const reports = (await linkState()).presence!.reports;
  await other.close();
  await page.bringToFront();
  await expect.poll(async () => (await linkState()).presence?.reports ?? 0, { timeout: 15_000 }).toBeGreaterThan(reports);
  expect((await linkState()).presence).toMatchObject({ state: "foreground", status: 200 });
});

test("the pairing page and the moving-chats banner stop asking, and ask again when the connection changes", async () => {
  const pair = await context.newPage();
  await countAsks(pair);
  await pair.clock.install();
  await pair.goto(`${origin}/pair.html`);
  await expect(pair.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 15_000 });
  const settled = (await asks(pair))["cupola.pair.status"] ?? 0;
  // A minute later the page has not asked again: nothing is waiting for the computer.
  await pair.clock.runFor(60_000);
  expect((await asks(pair))["cupola.pair.status"] ?? 0).toBe(settled);
  // The worker says the connection changed: the page asks once.
  await pair.evaluate((key) => chrome.storage.session.set({ [key]: "reconnecting" }), LINK_PHASE_KEY);
  await expect.poll(async () => (await asks(pair))["cupola.pair.status"] ?? 0, { timeout: 10_000 }).toBe(settled + 1);
  await pair.evaluate((key) => chrome.storage.session.set({ [key]: "connected" }), LINK_PHASE_KEY);
  await pair.close();

  // The new tab's moving-chats banner (pages/movingChats.tsx): nothing to move, one question.
  const tab = await context.newPage();
  await countAsks(tab);
  await tab.clock.install();
  await tab.goto(`${origin}/newtab.html`);
  await expect.poll(async () => (await asks(tab))["cupola.upgrade.status"] ?? 0, { timeout: 15_000 }).toBe(1);
  await tab.clock.runFor(120_000);
  expect((await asks(tab))["cupola.upgrade.status"]).toBe(1);
  await tab.evaluate((key) => chrome.storage.session.set({ [key]: "reconnecting" }), LINK_PHASE_KEY);
  await tab.evaluate((key) => chrome.storage.session.set({ [key]: "connected" }), LINK_PHASE_KEY);
  await expect.poll(async () => (await asks(tab))["cupola.upgrade.status"] ?? 0, { timeout: 10_000 }).toBe(2);
  await tab.clock.runFor(120_000);
  expect((await asks(tab))["cupola.upgrade.status"]).toBe(2);
  await tab.close();
});

test("Settings → About: Check again asks the computer now and says so while it asks", async () => {
  const about = await context.newPage();
  await countAsks(about);
  await about.goto(`${origin}/index.html#/settings/about`);
  const status = about.getByTestId("cupola-update-status");
  await expect(status).not.toHaveAttribute("data-state", "unknown", { timeout: 30_000 });
  const check = about.getByTestId("cupola-update-check");
  await expect(check).toHaveText("Check again");
  await about.getByText("Updates", { exact: true }).scrollIntoViewIfNeeded();
  await capture("about-update.png", about);
  await check.click();
  await expect.poll(async () => (await asks(about))["cupola.update.status+fresh"] ?? 0, { timeout: 10_000 }).toBe(1);
  await expect(check).toHaveText("Check again", { timeout: 15_000 });
  await expect(check).toBeEnabled();
  await expect(status).not.toHaveAttribute("data-state", "unknown");
  await capture("about-update-checked.png", about);
  await about.close();
});

test("a host that stops answering on an open socket is noticed, and the connection comes back with it", async () => {
  test.setTimeout(300_000);
  // Quiet: no Cupola tab focused (no presence reports), only the pairing page, which asks nothing
  // once paired. A healthy host is heard from in every liveness window and the socket stays: since
  // T3 Code v0.1.12 its server sends a Pong on the worker's T3 socket every 20 s, so the worker
  // seldom has to ask; before, each window ended in a liveness check the host answered. Either is
  // a frame from the host, and two windows' worth must arrive.
  const blank = await context.newPage();
  await blank.goto("about:blank");
  const quiet = await context.newPage();
  await quiet.goto(`${origin}/pair.html`);
  await blank.bringToFront();
  await page.goto("about:blank");
  const healthy = await linkState(quiet);
  expect(healthy.phase).toBe("connected");
  await expect
    .poll(async () => (await linkState(quiet)).framesHeard - healthy.framesHeard, { timeout: 90_000, intervals: [1_000] })
    .toBeGreaterThanOrEqual(2);
  expect((await linkState(quiet)).phase).toBe("connected");
  expect((await linkState(quiet)).socketsConnected).toBe(healthy.socketsConnected);
  await blank.close();

  // Frozen: the socket stays open (the kernel keeps it), and nothing answers on it.
  process.kill(host.pid, "SIGSTOP");
  try {
    await expect.poll(async () => (await linkState(quiet)).phase, { timeout: 90_000, intervals: [1_000] }).not.toBe("connected");
  } finally {
    process.kill(host.pid, "SIGCONT");
  }
  await expect.poll(async () => (await linkState(quiet)).phase, { timeout: 60_000, intervals: [1_000] }).toBe("connected");
  await quiet.close();
  // Tabs carry on over the new socket: the app lists the computer's Projects (which one leads
  // depends on the tests before this one).
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(new RegExp(`^(${PROJECT}|added-later)$`)).first()).toBeVisible({ timeout: 30_000 });
});
