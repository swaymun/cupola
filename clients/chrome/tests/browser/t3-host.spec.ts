/**
 * Cupola for Chrome as T3 Code's web app, against a throwaway Cupola host (Cupola's TypeScript
 * entry with T3's server inside, tsHost.ts). Every call a tab makes crosses the sealed channel's
 * `t3.socket` (RPC.md "T3 socket", the browser's allow-list); nothing else talks to the host.
 *
 * One run, in order: pair from the first-run page; the app page lists the host's Project; the new
 * tab page starts a chat with T3's replay agent (no model) and the chat streams its reply; a second
 * message from T3's own composer; a link opens as a Chrome tab; the right panel's launcher, the
 * files, diff and Computer panels; recent chats and a chat's address; no console error; nothing
 * asked outside loopback; forget.
 *
 * Captures go to .local/evidence/EXT-T3-UI/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { CALL_LOG_REQUEST, LINK_STATE_REQUEST, type CallLogEntry } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { runCommand, showCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-T3-UI/ui");
const PROJECT = "notes-project";
const FIRST_PROMPT = "Summarize the notes in this project";
/** The closing line of every turn T3's replay agent plays. */
const REPLAY_REPLY = "This turn is a replay. It costs nothing, so send it again as often as you need.";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let host: TsHost;
let context: BrowserContext;
let worker: Worker;
let page: Page;
let profile: string;
const workerLog: Array<string> = [];
const pageLog: Array<string> = [];
const outside: Array<string> = [];
let environmentId = "";
let chatId = "";

/** The Mac helper's sentence when Accessibility is not granted (computer-sessions `blockedControlCapability`). */
const ACCESSIBILITY_REASON =
  "On your Mac, allow Cupola in System Settings → Privacy & Security → Accessibility, then reopen this view.";

/**
 * A stand-in computer-use helper (`WONDER_COMPUTER_USE_BIN`): its `--discover-sources` worker answers
 * every query with the current `snapshot.json`, so a test changes what the computer reports by
 * rewriting that file. Any other use of the helper ends at once.
 */
function computerHelper(directory: string): { readonly bin: string; readonly report: (snapshot: object) => void } {
  const bin = Path.join(directory, "computer-use-helper");
  const report = (snapshot: object) => FS.writeFileSync(Path.join(directory, "snapshot.json"), JSON.stringify(snapshot));
  report({ available: false, sources: [] });
  FS.writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'cd "$(dirname "$0")" || exit 1',
      '[ "$1" = --discover-sources ] || exit 0',
      "while IFS= read -r request; do cat snapshot.json; printf '\\n'; done",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { bin, report };
}

let helper: ReturnType<typeof computerHelper>;
let helperDir = "";

const capture = (name: string, target: Page = page) =>
  target.screenshot({ path: Path.join(evidenceDir, name) });

/** Asks the worker through the control interface, as Cupola's own pages do. */
const ask = <T>(target: Page, message: object | string): Promise<T> =>
  target.evaluate((value) => chrome.runtime.sendMessage(value) as Promise<T>, message);

/**
 * One T3 call from the app page over its own link socket: the page's `WebSocket` is the port to
 * the worker, which carries it through the sealed channel. The test sets up the host this way
 * (a Project, the replay agent), as the app's own settings would, with the browser's permissions.
 */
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
  helperDir = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-helper-"));
  helper = computerHelper(helperDir);
  host = await startTsHost({ env: { WONDER_COMPUTER_USE_ENABLED: "1", WONDER_COMPUTER_USE_BIN: helper.bin } });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-t3-"));
  process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = "1";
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
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  worker.on("console", (message) => workerLog.push(`${message.type()}: ${message.text()}`));
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  // A page that stops rendering logs nothing to its console; the failure output names the crash.
  page.on("pageerror", (error) => pageLog.push(`uncaught: ${error.stack ?? error.message}`));
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`worker console:\n${workerLog.join("\n")}`);
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`call log:\n${JSON.stringify(await page?.evaluate((request) => chrome.runtime.sendMessage(request), CALL_LOG_REQUEST).catch(() => null))}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 3000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (helperDir) FS.rmSync(helperDir, { recursive: true, force: true });
});

test("first run leads to pairing, and the page's one command connects this browser", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/pair.html`);
  await expect(page.getByRole("heading", { name: "Connect Cupola to your computer" })).toBeVisible();

  const { command } = await showCommand(page, host);
  await capture("pair-command.png");
  // No link to paste and no second code: one command, run on this computer.
  await expect(page.getByTestId("pair-link")).toHaveCount(0);
  await expect(page.getByTestId("pair-verification")).toHaveCount(0);
  const run = runCommand(host, command);
  expect(run.status, run.stderr).toBe(0);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  const devices = await host.api<ReadonlyArray<{ kind?: string }>>("GET", "/api/v1/devices");
  expect(devices.map((device) => device.kind)).toEqual(["browser"]);
  await capture("pair-connected.png");
});

test("the app page is T3's web app, served through the sealed channel", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveTitle("Cupola");
  // Set up the host as the app's own settings would: a Project and T3's replay agent.
  const created = await t3Call<{ projectId: string; workspaceRoot: string }>(page, "projects.createNew", {
    name: PROJECT,
  });
  // Files for the files panel, written into the new Project's folder on the computer.
  FS.writeFileSync(Path.join(created.workspaceRoot, "README.md"), "# Notes project\n\nA throwaway Project for Cupola's browser tests.\n");
  FS.mkdirSync(Path.join(created.workspaceRoot, "src"), { recursive: true });
  FS.writeFileSync(Path.join(created.workspaceRoot, "src", "hello.ts"), 'export const hello = "world";\n');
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
  const config = await t3Call<{ environment: { environmentId: string } }>(page, "server.getConfig", {});
  environmentId = config.environment.environmentId;
  await page.reload();
  await expect(page.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
  await capture("app-home.png");
  const log = await ask<ReadonlyArray<CallLogEntry>>(page, CALL_LOG_REQUEST);
  expect(log.some((entry) => entry.kind === "rpc" && entry.name === "orchestration.subscribeShell")).toBe(true);
});

test("the new tab page starts a chat with the computer's agent, and the chat streams its reply", async () => {
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-field")).toBeVisible();
  await expect(page.getByTestId("newtab-project")).toHaveAttribute("aria-label", `Project: ${PROJECT}`, { timeout: 30_000 });
  await expect(page.getByRole("button", { name: /Showcase/ })).toBeVisible({ timeout: 30_000 });
  await capture("newtab.png");
  const field = page.getByTestId("newtab-field");
  await field.fill(FIRST_PROMPT);
  await field.press("ControlOrMeta+Enter");
  await expect(page).toHaveURL(new RegExp(`${origin}/index.html#/${environmentId}/[^/]+$`), { timeout: 30_000 });
  chatId = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1)!);
  await expect(page.getByText(FIRST_PROMPT).first()).toBeVisible({ timeout: 30_000 });
  // T3's replay agent plays a recorded turn: the reply streams in and the run finishes.
  await expect(page.getByText(REPLAY_REPLY)).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
  // The chat is listed in the sidebar under its Project.
  await expect(page.locator("[data-thread-item]").filter({ hasText: FIRST_PROMPT })).toHaveCount(1);
  await capture("chat.png");
});

test("a second message from T3's own composer gets its own reply", async () => {
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type("Run it once more");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Run it once more").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(REPLAY_REPLY)).toHaveCount(2, { timeout: 60_000 });
});

test("a link in a chat opens as a Chrome tab, not in a browser panel", async () => {
  const LINK = "https://docs.example.com/cupola-link-check";
  // Answered here, never by the network.
  await context.route(`${LINK}*`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>Linked page</title>" }));
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type(`Read ${LINK} please`);
  await page.keyboard.press("Enter");
  const link = page.locator(`a[href="${LINK}"]`).first();
  await expect(link).toBeVisible({ timeout: 30_000 });
  const [opened] = await Promise.all([context.waitForEvent("page"), link.click()]);
  await expect(opened).toHaveURL(LINK);
  await opened.close();
  // The chat stayed where it was: nothing opened inside the app.
  expect(decodeURIComponent(page.url())).toContain(chatId);
  // The third turn's reply comes in below the message that asked it. Not a count of every reply:
  // the timeline keeps only what is on screen, and the first reply can scroll out of the page.
  const asked = page.getByText(`Read ${LINK} please`).last();
  await expect(async () => {
    const question = await asked.boundingBox();
    const reply = await page.getByText(REPLAY_REPLY).last().boundingBox();
    expect(question).not.toBeNull();
    expect(reply?.y ?? -1).toBeGreaterThan(question!.y);
  }).toPass({ timeout: 60_000 });
});

test("the right panel offers T3's surfaces and Cupola's Computer, without the browser", async () => {
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  const launcher = page.getByLabel("Open a surface");
  await expect(launcher).toBeVisible();
  for (const surface of ["Terminal", "Files", "Diff", "Computer"]) {
    await expect(launcher.getByText(surface, { exact: true })).toBeVisible();
  }
  await expect(launcher.getByText("Browser", { exact: true })).toHaveCount(0);
  await capture("right-panel.png");
});

test("the files panel lists the Project's files and opens one", async () => {
  await page.getByLabel("Open a surface").getByText("Files", { exact: true }).click();
  const readme = page.getByRole("treeitem", { name: "README.md" });
  await expect(readme).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("treeitem", { name: "src" })).toBeVisible();
  await readme.click();
  await expect(page.getByText("A throwaway Project for Cupola's browser tests.").first()).toBeVisible({ timeout: 30_000 });
  await capture("files.png");
});

test("the diff panel shows the Project's uncommitted changes", async () => {
  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /^Diff/ }).click();
  // The files the test wrote into the new Project are uncommitted changes, listed by T3's diff.
  await expect(page.getByText("src/hello.ts").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("README.md").last()).toBeVisible();
  await capture("diff.png");
});

test("the Computer panel shows the paired computer and why it shows no screen here", async () => {
  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /Computer/ }).click();
  const panel = page.getByTestId("computer-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("computer-name")).toHaveText("Test computer", { timeout: 30_000 });
  // The stand-in helper shares no screen and says nothing about control: the panel says so, with
  // what to do, and adds no control line.
  await expect(panel.getByTestId("computer-state")).toHaveAttribute("data-state", "unavailable", { timeout: 30_000 });
  await expect(panel.getByTestId("computer-state")).toContainText("does not share its screen");
  await expect(panel.getByTestId("computer-control-reason")).toHaveCount(0);
  await capture("computer.png");
});

test("the Computer panel says why control is off, in the phone's sentence, without a session", async () => {
  const panel = page.getByTestId("computer-panel");
  // A Mac that shares one window but has no Accessibility grant, as the Mac helper reports it.
  helper.report({
    available: true,
    sources: [{ kind: "window", id: "app:com.apple.TextEdit#41", appId: "com.apple.TextEdit", name: "Notes", appName: "TextEdit", windowTitle: "Notes" }],
    capture: { available: true },
    control: { available: false, provider: "core-graphics-v1", requiresAccessibility: true, windowControlAvailable: false, reason: "accessibility_permission_required" },
  });
  // The host keeps a discovery answer a few seconds; Refresh asks again until the new one arrives.
  await expect(async () => {
    await panel.getByRole("button", { name: "Refresh" }).click();
    await expect(panel.getByTestId("computer-control-reason")).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 60_000 });
  await expect(panel.getByTestId("computer-control-reason")).toHaveText(`View only. ${ACCESSIBILITY_REASON}`);
  await expect(panel.getByTestId("computer-sources")).toContainText("TextEdit");
  await capture("computer-control-reason.png");
});

test("recent chats and the chat address come from T3, and a chat opens in its own tab", async () => {
  const { chats } = await ask<{ chats: ReadonlyArray<{ id: string; environmentId: string; title: string; project: string }> }>(
    page,
    { t: "cupola.chats.recent", query: "summarize", limit: 5 },
  );
  expect(chats).toHaveLength(1);
  expect(chats[0]).toMatchObject({ id: chatId, environmentId, title: FIRST_PROMPT, project: PROJECT });
  const tab = await context.newPage();
  await tab.goto(`${origin}/index.html#/${encodeURIComponent(environmentId)}/${encodeURIComponent(chatId)}`);
  // The timeline renders what is on screen: the latest message and its reply.
  await expect(tab.getByText("Read https://docs.example.com/cupola-link-check please").first()).toBeVisible({ timeout: 30_000 });
  await expect(tab.getByText(REPLAY_REPLY).last()).toBeVisible();
  await tab.close();
});

test("the app page logged no error", async () => {
  const errors = pageLog.filter(
    (line) =>
      line.startsWith("error:") &&
      // The pairing page's first-run check against the default port, where nothing answers, and the
      // test host's answer to its probe claim.
      !line.includes("ERR_CONNECTION_REFUSED") &&
      !line.includes("status of 422") &&
      // T3's asset addresses name the link address (assets are not served over the channel yet).
      !line.includes("ERR_NAME_NOT_RESOLVED"),
  );
  expect(errors).toEqual([]);
});

test("nothing but the paired computer on loopback was asked, and the worker kept one sealed connection", async () => {
  const unexpected = outside.filter(
    (request) =>
      // The paired computer's own listener (pairing, the sealed channel).
      !request.includes(`//127.0.0.1:${host.port}/`) &&
      // The pairing page's first-run check on the default port, before the test chose another.
      request !== "GET http://127.0.0.1:3777/healthz" &&
      // T3's asset addresses (a Project's icon) name the link address, which never resolves:
      // assets over the sealed channel are not served yet, so these fail in the browser.
      !request.startsWith("GET http://this-computer.cupola.invalid/api/assets/") &&
      // The chat link the link test opened, answered by the test's own route.
      !request.startsWith("GET https://docs.example.com/cupola-link-check"),
  );
  expect(unexpected).toEqual([]);
  const link = await ask<{ paired: boolean; phase: string }>(page, LINK_STATE_REQUEST);
  expect(link).toMatchObject({ paired: true, phase: "connected" });
});

test("forgetting this computer returns to the pairing page", async () => {
  await page.goto(`${origin}/pair.html`);
  await page.getByTestId("pair-forget").click();
  await expect(page.getByTestId("pair-forgot")).toBeVisible({ timeout: 30_000 });
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/pair.html`);
  // Nothing is paired. With nothing paired the pairing page asks for a new code as it loads
  // (PairPage.tsx), so by now the status is `none` or that code waiting, never the computer.
  // Asserting `none` alone raced the page (seen 1 run in 4, T3-PULL-2026-11-20: `waiting`, a new code).
  const link = await ask<{ paired: boolean }>(page, LINK_STATE_REQUEST);
  expect(link).toMatchObject({ paired: false });
  const status = await ask<{ state: string }>(page, { t: "cupola.pair.status" });
  expect(["none", "waiting"]).toContain(status.state);
});
