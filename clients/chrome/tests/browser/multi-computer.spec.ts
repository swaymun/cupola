/**
 * Cupola for Chrome with two computers (W18-CHROME-MULTI-COMPUTER), against two throwaway hosts
 * (tsHost.ts, each with its own data folder, home and port): "Studio Mac" is this computer, paired
 * first as a person does; "Mac mini" is added from Settings → Connections → Other computers → Add a
 * computer (pair.html#add) with the same one-command pairing.
 *
 * 1. Both computers are listed with their connection; T3's own environment list has the Mac mini
 *    as a saved environment at its link address (extension/src/app/otherComputers.ts).
 * 2. A chat started on the Mac mini by a paired phone shows in the chat list under the Mac mini; a
 *    new chat started in Chrome in the Mac mini's Project is created on the Mac mini, not here.
 * 3. The Mac mini stops: Other computers says it is not reachable, and this computer keeps
 *    working (its Project and a new chat on it).
 *
 * Captures go to .local/evidence/W18-CHROME-MULTI-COMPUTER/ui/ (`CUPOLA_CAPTURE_PREFIX` names a run).
 */
import { spawn } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand, runCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, t3Dir, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-MULTI-COMPUTER/ui");
const prefix = process.env.CUPOLA_CAPTURE_PREFIX ? `${process.env.CUPOLA_CAPTURE_PREFIX}-` : "";
const PHONE_CLI = Path.join(t3Dir, "cupola/modules/t3-socket/test/phoneChat.ts");
const STUDIO_PROJECT = "Studio notes";
const MINI_PROJECT = "Mini garden";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-multi-"));
let studio: TsHost | undefined;
let mini: TsHost | undefined;
let context: BrowserContext | undefined;
let profile = "";
let page: Page;
let miniKey = "";
let studioEnvironment = "";
let miniEnvironment = "";
let miniProjectId = "";
let studioProjectId = "";
const pageLog: Array<string> = [];

const capture = async (name: string, target: Page = page) => {
  await target.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
  });
  await target.screenshot({ path: Path.join(evidenceDir, `${prefix}${name}`) });
};

/** One T3 call over the app page's own link socket to `computer` (`this-computer` or another computer's key). */
async function t3Call<T>(computer: string, tag: string, payload: unknown): Promise<T> {
  return page.evaluate(
    ({ computer, tag, payload }) =>
      new Promise<unknown>((resolve, reject) => {
        const socket = new WebSocket(`ws://${computer}.cupola.invalid/ws`);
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
    { computer, tag, payload },
  ) as Promise<T>;
}

/** Sets a computer up as its own settings would: a Project and T3's replay agent (no model). */
async function setUp(computer: string, project: string): Promise<{ environmentId: string; projectId: string }> {
  const created = await t3Call<{ projectId: string }>(computer, "projects.createNew", { name: project });
  await t3Call(computer, "server.updateSettings", {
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
  type Config = { environment: { environmentId: string }; providers: ReadonlyArray<{ instanceId: string; models: ReadonlyArray<{ slug: string }> }> };
  const replayModel = async () =>
    (await t3Call<Config>(computer, "server.getConfig", {})).providers.find((provider) => provider.instanceId === "devReplay")?.models[0]?.slug ?? null;
  await expect.poll(replayModel, { timeout: 60_000 }).not.toBeNull();
  replayModels.set(computer, (await replayModel())!);
  const config = await t3Call<Config>(computer, "server.getConfig", {});
  return { environmentId: config.environment.environmentId, projectId: created.projectId };
}

/** The replay agent's model on each computer, once set up. */
const replayModels = new Map<string, string>();

/** A phone paired with `host` starts a chat there through the sealed channel (sidebar-projects.spec.ts). */
async function phoneChat(host: TsHost, model: string, projectId: string, title: string): Promise<string> {
  const request = {
    port: host.port,
    origin: host.publicOrigin,
    capability: host.capability,
    dataDir: host.dataDir,
    projectId,
    title,
    instanceId: "devReplay",
    model,
  };
  const state = Path.join(scratch, `phone-${host.port}.json`);
  const { status, stdout, stderr } = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(hostNode(), [PHONE_CLI, state, JSON.stringify(request)], {
      cwd: Path.dirname(PHONE_CLI),
      env: { ...process.env, HOME: scratch },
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
  return (JSON.parse(stdout.slice(stdout.lastIndexOf("PHONECHAT ") + "PHONECHAT ".length)) as { threadId: string }).threadId;
}

/** Whether a computer's T3 has the chat: its shell snapshot (`orchestration.subscribeShell`'s first item) over that computer's link socket. */
async function hasThread(computer: string, threadId: string): Promise<boolean> {
  const shell = await page.evaluate(
    (computer) =>
      new Promise<string>((resolve, reject) => {
        const socket = new WebSocket(`ws://${computer}.cupola.invalid/ws`);
        const timer = setTimeout(() => reject(new Error("orchestration.subscribeShell: nothing in 30 s")), 30_000);
        socket.addEventListener("open", () =>
          socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeShell", payload: {}, headers: [] })),
        );
        socket.addEventListener("message", (event: MessageEvent) => {
          const frame = JSON.parse(String(event.data)) as { _tag: string; requestId?: string };
          if (frame.requestId !== "1" || (frame._tag !== "Chunk" && frame._tag !== "Exit")) return;
          clearTimeout(timer);
          socket.close();
          resolve(String(event.data));
        });
      }),
    computer,
  );
  return shell.includes(JSON.stringify(threadId));
}

const listComputers = () =>
  page.evaluate(
    () =>
      chrome.runtime.sendMessage({ t: "cupola.computers.list" }) as Promise<{
        computers: ReadonlyArray<{ key: string; primary: boolean; name?: string; connection?: string; environmentId?: string }>;
      }>,
  );

/** T3's sidebar layout: grouped by Project (Cupola's start) or one list ("Chats"), as sidebar-projects.spec.ts switches it. */
async function useLayout(grouped: boolean): Promise<void> {
  await page.evaluate((grouped) => {
    const key = "t3code:client-settings:v1";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...settings, boringSidebarEnabled: grouped }));
  }, grouped);
  await page.reload();
  await expect(page.getByTestId("sidebar-project-folder").first()).toBeVisible({ visible: grouped, timeout: 30_000 });
}

const sidebarRow = (environmentId: string, threadId: string) => page.locator(`[data-thread-item="${environmentId}:${threadId}"]`);

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  [studio, mini] = await Promise.all([startTsHost({ hostName: "Studio Mac" }), startTsHost({ hostName: "Mac mini" })]);
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-multi-"));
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
  await pairWithCommand(page, studio);
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page log (tail):\n${pageLog.slice(-60).join("\n")}`);
  console.log(`Studio Mac (tail):\n${studio?.output().slice(-3000)}`);
  console.log(`Mac mini (tail):\n${mini?.output().slice(-3000)}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `${prefix}failure-${info.title.slice(0, 40).replace(/\W+/g, "-")}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await Promise.all([studio?.stop(), mini?.stop()]);
  if (profile !== "") FS.rmSync(profile, { recursive: true, force: true });
  FS.rmSync(scratch, { recursive: true, force: true });
});

test("1. a second computer is paired from Settings → Connections; both are listed with their connection", async () => {
  ({ environmentId: studioEnvironment, projectId: studioProjectId } = await (async () => {
    await page.goto(`${origin}/index.html`);
    return setUp("this-computer", STUDIO_PROJECT);
  })());
  await page.goto(`${origin}/index.html#/settings/connections`);
  await expect(page.getByTestId("this-computer-name")).toHaveText("Studio Mac", { timeout: 30_000 });
  await expect(page.getByTestId("other-computers-add")).toBeVisible();
  await expect(page.getByTestId("other-computer")).toHaveCount(0);
  await capture("1-connections-one-computer.png");

  await page.getByTestId("other-computers-add").click();
  await expect(page).toHaveURL(/pair\.html#add/);
  await expect(page.getByTestId("add-computer")).toHaveAttribute("data-view", "form", { timeout: 30_000 });
  await capture("1-add-computer.png");
  await page.getByTestId("add-computer-port").fill(String(mini!.port));
  await page.getByTestId("add-computer-port-connect").click();
  await expect(page.getByTestId("add-computer-command")).toBeVisible({ timeout: 30_000 });
  const command = (await page.getByTestId("add-computer-command").innerText()).trim();
  const fingerprint = (await page.getByTestId("add-computer-fingerprint").innerText()).trim();
  await capture("1-add-computer-command.png");
  const run = runCommand(mini!, command);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain(`key ${fingerprint}`);
  await expect(page.getByTestId("add-computer-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await capture("1-add-computer-connected.png");

  // The Mac mini lists this browser; the Studio Mac still lists only its own pairing.
  const miniDevices = await mini!.api<ReadonlyArray<{ kind?: string }>>("GET", "/api/v1/devices");
  expect(miniDevices.map((device) => device.kind)).toEqual(["browser"]);

  await expect.poll(async () => (await listComputers()).computers.length, { timeout: 30_000 }).toBe(2);
  const listed = (await listComputers()).computers;
  expect(listed.map((computer) => [computer.primary, computer.name, computer.connection])).toEqual([
    [true, "Studio Mac", "connected"],
    [false, "Mac mini", "connected"],
  ]);
  miniKey = listed[1]!.key;
  expect(miniKey).toMatch(/^computer-[0-9a-f]{12}$/);

  await page.goto(`${origin}/index.html#/settings/connections`);
  const row = page.getByTestId("other-computer");
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await expect(row).toHaveAttribute("data-connection", "connected");
  await expect(row.getByTestId("other-computer-name")).toHaveText("Mac mini");
  await expect(row.getByTestId("other-computer-state")).toHaveText("Connected");
  await expect(page.getByTestId("this-computer-state")).toHaveText("Connected");
  await capture("1-connections-two-computers.png");
});

test("2. a chat started on the Mac mini shows under the Mac mini; a new chat in its Project lands there", async () => {
  await page.goto(`${origin}/index.html`);
  ({ environmentId: miniEnvironment, projectId: miniProjectId } = await setUp(miniKey, MINI_PROJECT));
  expect(miniEnvironment).not.toBe(studioEnvironment);
  // The worker read the Mac mini's descriptor: T3's app has it as an environment of its own.
  await expect.poll(async () => (await listComputers()).computers[1]?.environmentId, { timeout: 30_000 }).toBe(miniEnvironment);

  const phoneTitle = "Water the tomatoes";
  const phoneThread = await phoneChat(mini!, replayModels.get(miniKey)!, miniProjectId, phoneTitle);
  // And one on this computer, so both computers' Projects have a folder in the list.
  const studioTitle = "Sketch the studio layout";
  const studioThread = await phoneChat(studio!, replayModels.get("this-computer")!, studioProjectId, studioTitle);
  await page.reload();
  // Both computers' Projects are in one list; the Mac mini's chat is under its Project and names its computer.
  await expect(page.getByText(STUDIO_PROJECT).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(MINI_PROJECT).first()).toBeVisible({ timeout: 30_000 });
  await expect(sidebarRow(miniEnvironment, phoneThread)).toBeVisible({ timeout: 30_000 });
  await expect(sidebarRow(studioEnvironment, studioThread)).toBeVisible({ timeout: 30_000 });
  await capture("2-sidebar-both-computers.png");
  // T3's one-list layout ("Chats") names each chat's computer under its title.
  await useLayout(false);
  await expect(sidebarRow(miniEnvironment, phoneThread)).toContainText("Mac mini", { timeout: 30_000 });
  await expect(sidebarRow(studioEnvironment, studioThread)).toContainText("Studio Mac");
  await capture("2-sidebar-chats-layout-names-computers.png");
  await useLayout(true);
  // The list fades rows in and moves them as both computers' chats arrive: click until the chat opens.
  await expect(async () => {
    await sidebarRow(miniEnvironment, phoneThread).click();
    expect(decodeURIComponent(page.url())).toMatch(new RegExp(`#/${miniEnvironment}/${phoneThread}$`));
  }).toPass({ timeout: 30_000 });
  await expect(page.getByText(phoneTitle).first()).toBeVisible({ timeout: 30_000 });
  await capture("2-mini-chat-open.png");

  // A new chat from Chrome, in the Mac mini's Project, with T3's own composer.
  const prompt = "Plan the mini garden beds";
  await page.getByRole("button", { name: `New thread in ${MINI_PROJECT}` }).first().click({ force: true });
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type(prompt);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/${miniEnvironment}/[^/]+$`), { timeout: 30_000 });
  const newThread = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1)!);
  await expect(page.getByText(prompt).first()).toBeVisible({ timeout: 30_000 });
  await expect(sidebarRow(miniEnvironment, newThread)).toBeVisible({ timeout: 30_000 });
  // It is on the Mac mini, and not on this computer.
  await expect.poll(() => hasThread(miniKey, newThread), { timeout: 30_000 }).toBe(true);
  expect(await hasThread("this-computer", newThread)).toBe(false);
  await capture("2-new-chat-on-mini.png");
});

test("3. the Mac mini stops: its state says so, and this computer keeps working", async () => {
  await mini!.stop();
  await page.goto(`${origin}/index.html#/settings/connections`);
  const row = page.getByTestId("other-computer");
  await expect(row).toHaveAttribute("data-connection", "reconnecting", { timeout: 30_000 });
  await expect(row.getByTestId("other-computer-state")).toHaveText("Not reachable");
  await expect(row.getByTestId("other-computer-reason")).toContainText("Cupola isn't answering");
  await expect(page.getByTestId("this-computer-state")).toHaveText("Connected");
  await capture("3-connections-mini-stopped.png");

  // This computer answers as before: its Project is listed and a new chat starts on it.
  await page.goto(`${origin}/index.html`);
  await expect(page.getByText(STUDIO_PROJECT).first()).toBeVisible({ timeout: 30_000 });
  const prompt = "Outline the studio notes";
  await page.getByRole("button", { name: `New thread in ${STUDIO_PROJECT}` }).first().click({ force: true });
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type(prompt);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/${studioEnvironment}/[^/]+$`), { timeout: 30_000 });
  const studioThread = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1)!);
  await expect(page.getByText(prompt).first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => hasThread("this-computer", studioThread), { timeout: 30_000 }).toBe(true);
  await capture("3-studio-keeps-working.png");
  expect((await listComputers()).computers.map((computer) => computer.connection)).toEqual(["connected", "reconnecting"]);
});
