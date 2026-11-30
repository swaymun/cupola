/**
 * First run with T3 Code's history on the computer: Cupola for Chrome offers to bring it in, and
 * the chats come in and continue. Against real hosts (tsHost.ts: Cupola's TypeScript entry with
 * T3's server inside); no stub answers any import call.
 *
 * The person's home `H` is shared by two hosts, as one computer would be:
 *
 * 1. `H/.t3` is a T3 Code home made by upstream T3: T3's own server (host A, whose data directory
 *    is `H/.t3`) runs one chat with T3's replay agent, then T3's orchestrator with its test provider
 *    adds recorded chats (clients/t3/cupola/migrate/test/support/t3home-cli.ts: a Codex chat, a
 *    Claude chat, a Codex chat with a helper thread; no model).
 * 2. Host B is Cupola on the same computer (HOME `H`, so `~/.t3` is T3 Code's). A new browser pairs
 *    with it: T3's welcome page and the empty chat list offer "Import 4 chats from T3 Code"; the
 *    import shows its progress and the chats fill the list.
 * 3. A message sent in the imported replay chat gets its reply on the same agent session T3 Code
 *    started (the provider thread's native id is A's).
 * 4. T3 Code gets one more chat; the welcome page then offers only that one, and imports it.
 *
 * One state is scripted, because this host does not serve it yet: the upgrade's "Moving your
 * chats… n of m", shown on the empty list instead of an offer or a blank page.
 *
 * Captures go to .local/evidence/EXT-FIRST-RUN/ui/.
 */
import { spawnSync } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, t3Dir, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-FIRST-RUN/ui");
const MIGRATE = Path.join(t3Dir, "cupola/migrate");
const T3HOME_CLI = Path.join(MIGRATE, "test/support/t3home-cli.ts");
const REPLAY_PROJECT = "replay-notes";
const REPLAY_PROMPT = "Summarize the notes in this project";
const CONTINUE_PROMPT = "Pick up where we left off";
/** The closing line of every turn T3's replay agent plays. */
const REPLAY_REPLY = "This turn is a replay. It costs nothing, so send it again as often as you need.";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

const personHome = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-first-run-home-"));
const t3CodeHome = Path.join(personHome, ".t3");
let hostA: TsHost | undefined;
let hostB: TsHost | undefined;
const contexts: Array<{ context: BrowserContext; profile: string }> = [];
const pageLog: Array<string> = [];
let page: Page;
let environmentId = "";
let replayChatId = "";
let nativeInT3Code = "";

const capture = (name: string, target: Page = page) => target.screenshot({ path: Path.join(evidenceDir, name) });

/** Runs a script with the pinned Node; fails with its output. */
function node(args: ReadonlyArray<string>, cwd: string): string {
  const run = spawnSync(hostNode(), args, { cwd, encoding: "utf8", timeout: 120_000, env: { ...process.env, HOME: personHome } });
  if (run.status !== 0) throw new Error(`node ${args.join(" ")} exited ${run.status}:\n${run.stdout}\n${run.stderr}`);
  return run.stdout;
}

/** One SQL read of a T3 store, read-only (the host may be running). */
function readStore<T>(databasePath: string, sql: string, ...params: Array<string>): Array<T> {
  const script = `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});process.stdout.write(JSON.stringify(d.prepare(process.argv[2]).all(...process.argv.slice(3))));`;
  return JSON.parse(node(["-e", script, databasePath, sql, ...params], personHome)) as Array<T>;
}

const nativeIdOf = (databasePath: string, threadId: string) =>
  readStore<{ native: string | null }>(
    databasePath,
    "SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?",
    threadId,
  ).map((row) => row.native);

async function newBrowser(): Promise<Page> {
  const profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-first-run-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  contexts.push({ context, profile });
  context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const opened = await context.newPage();
  opened.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  return opened;
}

async function closeBrowsers(): Promise<void> {
  for (const { context, profile } of contexts.splice(0)) {
    await context.close();
    FS.rmSync(profile, { recursive: true, force: true });
  }
}

/** Pairs this browser with `host` through the pairing page: its command, run on this computer. */
async function pair(target: Page, host: TsHost): Promise<void> {
  await target.goto(`${origin}/pair.html`);
  await pairWithCommand(target, host);
}

/** One T3 call over the app page's own link socket, as t3-host.spec.ts sets up a host. */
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

/** T3's replay agent as a provider instance, as the app's own settings would add it. */
const addReplayAgent = (target: Page) =>
  t3Call(target, "server.updateSettings", {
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

test.beforeAll(() => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`host output (tail):\n${(hostA ?? hostB)?.output().slice(-4000)}`);
  for (const { context } of contexts) {
    for (const open of context.pages()) {
      console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 3000)}`);
      await open.screenshot({ path: Path.join(evidenceDir, `failure-${Date.now()}.png`) }).catch(() => {});
    }
  }
});

test.afterAll(async () => {
  await closeBrowsers();
  await hostB?.stop();
  FS.rmSync(personHome, { recursive: true, force: true });
});

test("T3 Code's own server and test provider fill ~/.t3: a replay agent chat, Codex and Claude chats", async () => {
  hostA = await startTsHost({ home: personHome, baseDir: t3CodeHome, hostName: "T3 Code" });
  try {
    page = await newBrowser();
    await pair(page, hostA);
    await page.goto(`${origin}/index.html`);
    await t3Call(page, "projects.createNew", { name: REPLAY_PROJECT });
    await addReplayAgent(page);
    // As t3-host.spec.ts: the app reloads with the agent, and the new tab then offers its models.
    await page.reload();
    await expect(page.getByText(REPLAY_PROJECT).first()).toBeVisible({ timeout: 30_000 });
    await page.goto("chrome://newtab/");
    await expect(page.getByTestId("newtab-project")).toHaveAttribute("aria-label", `Project: ${REPLAY_PROJECT}`, { timeout: 30_000 });
    await expect(page.getByRole("button", { name: /Showcase/ })).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("newtab-field").fill(REPLAY_PROMPT);
    await page.getByTestId("newtab-field").press("ControlOrMeta+Enter");
    await expect(page).toHaveURL(new RegExp(`${origin}/index.html#/[^/]+/[^/]+$`), { timeout: 30_000 });
    replayChatId = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1)!);
    await expect(page.getByText(REPLAY_REPLY)).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
  } finally {
    await closeBrowsers();
    await hostA.stop();
    hostA = undefined;
  }
  // Upstream T3's orchestrator and test provider add their recorded chats to the same database.
  const built = node([T3HOME_CLI, "build", t3CodeHome, "multi_turn/codex", "multi_turn/claudeAgent", "subagent_v2/codex"], MIGRATE);
  expect(built).toContain("T3HOME ");
  const native = nativeIdOf(Path.join(t3CodeHome, "userdata", "statev2.sqlite"), replayChatId);
  expect(native).toHaveLength(1);
  nativeInT3Code = native[0] ?? "";
  expect(nativeInT3Code).not.toBe("");
});

test("first run: T3's welcome page and the empty chat list offer Import 4 chats from T3 Code", async () => {
  hostB = await startTsHost({ home: personHome, hostName: "Test computer" });
  // Before any browser asks: the host counts what T3 Code has (helper threads go with their chat).
  expect(await hostB.api("GET", "/api/v1/t3-code/import")).toEqual({ state: "ready", newChats: 4, updatedChats: 0, runningChats: 0 });
  page = await newBrowser();
  await pair(page, hostB);
  await page.goto(`${origin}/index.html`);
  // T3's own new-user setup, with Cupola's row in its Projects step.
  await expect(page).toHaveURL(`${origin}/index.html#/welcome`, { timeout: 30_000 });
  const row = page.getByTestId("welcome-t3-import");
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText("Import your T3 Code chats");
  await expect(row.getByTestId("t3-import-offer")).toHaveText("Import 4 chats from T3 Code");
  // T3's setup stays: its agents step is still there.
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();
  await capture("welcome-offer.png");

  // Skipping setup lands on the chat list, which is empty: it offers the same, not a blank page.
  await page.getByRole("button", { name: "Start without an agent" }).click();
  const hero = page.getByTestId("empty-t3-import");
  await expect(hero).toBeVisible({ timeout: 30_000 });
  await expect(hero.getByTestId("t3-import-offer")).toHaveText("Import 4 chats from T3 Code");
  await expect(hero.getByRole("button", { name: "Add project" })).toBeVisible();
  await capture("empty-offer.png");
  const config = await t3Call<{ environment: { environmentId: string } }>(page, "server.getConfig", {});
  environmentId = config.environment.environmentId;
});

test("scripted: while the computer moves the previous host's chats, the empty list says so instead", async () => {
  // The upgrade runner is not served by this host yet (CONTROL.md, "Upgrade and import"), so its
  // status is scripted at this tab's own control message; everything else is the real host.
  const tab = await page.context().newPage();
  tab.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await tab.addInitScript(() => {
    const runtime = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.runtime;
    if (runtime?.sendMessage === undefined) return;
    const send = runtime.sendMessage.bind(runtime) as (message: unknown) => Promise<unknown>;
    (runtime as unknown as { sendMessage: (message: unknown) => Promise<unknown> }).sendMessage = async (message) =>
      (message as { t?: unknown } | null)?.t === "cupola.upgrade.status"
        ? { state: "running", done: 412, total: 1280 }
        : send(message);
  });
  await tab.goto(`${origin}/index.html`);
  const moving = tab.getByTestId("empty-moving-chats");
  await expect(moving).toBeVisible({ timeout: 30_000 });
  await expect(moving).toContainText("They appear in the list as they arrive.");
  // The count is the banner's, on every page; the empty list does not repeat it.
  await expect(tab.getByTestId("moving-chats")).toHaveText("Moving your chats… 412 of 1,280");
  await expect(moving).not.toContainText("412");
  await expect(tab.getByTestId("empty-t3-import")).toHaveCount(0);
  await capture("empty-moving-chats.png", tab);
  await tab.close();
});

test("importing shows its progress, then the chats are in the list", async () => {
  await page.getByTestId("t3-import-offer").click();
  // The run's progress: on the page while it is empty, and in the banner once the chats arrive.
  await expect(page.getByTestId("t3-import-progress").or(page.getByTestId("t3-import-banner"))).toBeVisible({ timeout: 10_000 });
  await capture("importing.png");
  // The list: the newest chat on top, T3's older ones on its "Settled" shelf, which Cupola starts
  // open (extension/src/app/sidebarDefaults.ts): the imported chats are there without a click. A
  // click here would close it (and, landing while the list settles, only sometimes).
  await expect(page.locator("[data-thread-item]").filter({ hasText: REPLAY_PROMPT })).toHaveCount(1, { timeout: 30_000 });
  const settled = page.getByTestId("sidebar-settled-shelf-toggle");
  await expect(settled).toContainText("Settled");
  await expect(settled).toContainText("3", { timeout: 30_000 });
  await expect(settled).toHaveAttribute("aria-expanded", "true");
  // The recorded chats are titled by T3's fixtures ("Replay fixture: …"); their rows show Project initials.
  await expect(page.locator("[data-thread-item]").filter({ hasText: "Replay fixture" })).toHaveCount(3, { timeout: 30_000 });
  await expect(page.locator("[data-thread-item]")).toHaveCount(4);
  await capture("chat-list.png");
  expect(await hostB!.api("GET", "/api/v1/t3-code/import")).toEqual({ state: "done", imported: 4, updated: 0, skipped: 0, runningChats: 0 });
});

test("a message in the imported chat continues the agent session T3 Code started", async () => {
  // The person adds the same agent in Cupola that the chat used in T3 Code.
  await addReplayAgent(page);
  await page.goto(`${origin}/index.html#/${encodeURIComponent(environmentId)}/${encodeURIComponent(replayChatId)}`);
  await expect(page.getByText(REPLAY_PROMPT).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(REPLAY_REPLY)).toHaveCount(1, { timeout: 30_000 });
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type(CONTINUE_PROMPT);
  await page.keyboard.press("Enter");
  await expect(page.getByText(CONTINUE_PROMPT).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(REPLAY_REPLY)).toHaveCount(2, { timeout: 60_000 });
  await capture("continued.png");
  // One provider thread, the one T3 Code started: Cupola resumed it rather than starting another.
  expect(nativeIdOf(Path.join(hostB!.baseDir, "userdata", "statev2.sqlite"), replayChatId)).toEqual([nativeInT3Code]);
});

test("a second run offers only the chat started in T3 Code since, and brings it in", async () => {
  // The person used T3 Code again: one more chat, in a new Project (upstream T3, test provider).
  expect(node([T3HOME_CLI, "later", t3CodeHome, "3"], MIGRATE)).toContain("Kitchen garden");
  await page.goto(`${origin}/index.html#/welcome`);
  const row = page.getByTestId("welcome-t3-import");
  await expect(row.getByTestId("t3-import-offer")).toHaveText("Import 1 chat from T3 Code", { timeout: 30_000 });
  await capture("welcome-second-run.png");
  await row.getByTestId("t3-import-offer").click();
  await expect(row.getByTestId("t3-import-done")).toHaveText("Imported 1 chat from T3 Code.", { timeout: 30_000 });
  await capture("welcome-second-run-done.png");
  // The chat list has it (T3's "Settled" shelf now holds four recorded chats) ...
  await page.goto(`${origin}/index.html`);
  await expect(page.getByRole("button", { name: /Settled/ })).toContainText("4", { timeout: 30_000 });
  // ... and Settings → Threads, on a fresh page, says what the last run brought, with nothing new waiting.
  await page.goto(`${origin}/index.html#/settings/threads`);
  await page.reload();
  const status = page.getByTestId("t3-import-status");
  await status.scrollIntoViewIfNeeded({ timeout: 30_000 });
  await expect(status).toHaveAttribute("data-state", "done", { timeout: 30_000 });
  await expect(status).toHaveText("Imported 1 chat from T3 Code.");
  await capture("settings-after.png");
});

test("the app logged no error", async () => {
  const errors = pageLog.filter(
    (line) =>
      line.startsWith("error:") &&
      // T3's asset addresses name the link address (assets are not served over the channel yet).
      !line.includes("ERR_NAME_NOT_RESOLVED") &&
      // The pairing page's first-run check against the default port, where nothing answers.
      !line.includes("ERR_CONNECTION_REFUSED") &&
      !line.includes("status of 422"),
  );
  expect(errors).toEqual([]);
});
