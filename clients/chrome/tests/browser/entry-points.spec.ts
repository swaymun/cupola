/**
 * The two ways into Cupola from Chrome's own controls, against a throwaway Cupola host (tsHost.ts):
 * the toolbar button and the address bar keyword `c`. With nothing paired both lead to the pairing
 * page; once paired the button shows the app (the open tab, or a new one), `c <prompt>` starts a
 * chat that streams its reply, and a `Continue:` row opens the chat it names.
 *
 * Chrome's toolbar and address bar are not in a page, so the test raises the extension's own events
 * in its service worker (`chrome.action.onClicked`, `chrome.omnibox.onInputChanged` and
 * `onInputEntered`), as Chrome does on a click, a keystroke and Return. What the address bar shows
 * as its first row (`setDefaultSuggestion`) cannot be read back; omnibox.test.ts covers its text.
 *
 * Captures go to .local/evidence/EXT-BUGHUNT/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-BUGHUNT/ui");
const PROMPT = "Say hello from the address bar";
const REPLAY_REPLY = "This turn is a replay. It costs nothing, so send it again as often as you need.";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

let host: TsHost;
let context: BrowserContext;
let worker: Worker;
let page: Page;
let profile: string;
let chatUrl = "";

interface Suggestion {
  readonly content: string;
  readonly description: string;
}

/** A click on the toolbar button. */
const clickToolbarButton = () =>
  worker.evaluate(() => (chrome.action.onClicked as unknown as { dispatch: (tab: object) => void }).dispatch({}));

/** Typing `text` after the keyword: the rows the extension suggests under the first one. */
const typeInAddressBar = (text: string): Promise<ReadonlyArray<Suggestion>> =>
  worker.evaluate(
    (typed) =>
      new Promise<ReadonlyArray<Suggestion>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no suggestions in 20 s")), 20_000);
        (chrome.omnibox.onInputChanged as unknown as { dispatch: (text: string, suggest: (rows: ReadonlyArray<Suggestion>) => void) => void }).dispatch(
          typed,
          (rows) => {
            clearTimeout(timer);
            resolve(rows);
          },
        );
      }),
    text,
  );

/** Return in the address bar on `text` (the typed text, or a chosen row's content). */
const enterInAddressBar = (text: string, disposition: "currentTab" | "newForegroundTab" | "newBackgroundTab") =>
  worker.evaluate(
    ({ text, disposition }) =>
      (chrome.omnibox.onInputEntered as unknown as { dispatch: (text: string, disposition: string) => void }).dispatch(text, disposition),
    { text, disposition },
  );

const cupolaTabs = () => context.pages().filter((open) => open.url().startsWith(origin));

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-entry-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  page = context.pages()[0] ?? (await context.newPage());
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`host output (tail):\n${host?.output().slice(-3000)}`);
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}`);
    await open.screenshot({ path: Path.join(evidenceDir, `entry-points-failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("nothing paired: the toolbar button opens the pairing page, once", async () => {
  await clickToolbarButton();
  await expect.poll(() => cupolaTabs().map((open) => open.url()), { timeout: 20_000 }).toEqual([`${origin}/pair.html`]);
  const pairing = cupolaTabs()[0]!;
  await expect(pairing.getByRole("heading", { name: "Connect Cupola to your computer" })).toBeVisible();
  // A second click shows the same tab: no second pairing page.
  await clickToolbarButton();
  await expect(pairing.getByRole("heading", { name: "Connect Cupola to your computer" })).toBeVisible();
  expect(cupolaTabs()).toHaveLength(1);
  await pairing.screenshot({ path: Path.join(evidenceDir, "toolbar-unpaired.png") });
});

test("nothing paired: the address bar keyword suggests no chat and Return opens the pairing page", async () => {
  for (const open of cupolaTabs()) await open.close();
  expect(await typeInAddressBar("hello")).toEqual([]);
  const [opened] = await Promise.all([context.waitForEvent("page", { timeout: 20_000 }), enterInAddressBar("hello", "newForegroundTab")]);
  await expect(opened).toHaveURL(`${origin}/pair.html`);
  await expect(opened.getByRole("heading", { name: "Connect Cupola to your computer" })).toBeVisible();
  page = opened;
});

test("paired: the toolbar button opens the app, and shows that tab again instead of a second one", async () => {
  await pairWithCommand(page, host);
  // A Project and T3's replay agent, set up from the app page as its settings would.
  await page.goto(`${origin}/index.html`);
  await page.evaluate(
    async ({ node, agent }) => {
      const call = (tag: string, payload: unknown) =>
        new Promise<void>((resolve, reject) => {
          const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
          const timer = setTimeout(() => reject(new Error(`${tag}: no answer in 30 s`)), 30_000);
          socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })));
          socket.addEventListener("message", (event: MessageEvent) => {
            const frame = JSON.parse(String(event.data)) as { _tag: string; requestId?: string; exit?: { _tag: string } };
            if (frame._tag !== "Exit" || frame.requestId !== "1") return;
            clearTimeout(timer);
            socket.close();
            if (frame.exit?._tag === "Success") resolve();
            else reject(new Error(`${tag} failed: ${JSON.stringify(frame).slice(0, 600)}`));
          });
        });
      await call("projects.createNew", { name: "notes-project" });
      await call("server.updateSettings", {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: "devReplay",
          instance: { driver: "acpRegistry", displayName: "Replay agent", config: { source: "local", commandPath: node, commandArgs: [agent] } },
        },
      });
    },
    { node: hostNode(), agent: REPLAY_AGENT },
  );
  // No app tab open: the button opens one.
  await page.goto("about:blank");
  expect(cupolaTabs()).toHaveLength(0);
  const [app] = await Promise.all([context.waitForEvent("page", { timeout: 20_000 }), clickToolbarButton()]);
  await expect(app).toHaveURL(new RegExp(`^${origin}/index\\.html`));
  await expect(app.getByText("notes-project").first()).toBeVisible({ timeout: 30_000 });
  // With the app open on another page of itself, the button shows that tab.
  await app.goto(`${origin}/index.html#/settings/about`);
  await clickToolbarButton();
  await expect(app.getByText("Open source licenses").first()).toBeVisible({ timeout: 30_000 });
  expect(cupolaTabs()).toHaveLength(1);
  await app.screenshot({ path: Path.join(evidenceDir, "toolbar-paired.png") });
  await app.close();
});

test("paired: c <prompt> starts a chat in a new tab, and the chat streams its reply", async () => {
  const [chat] = await Promise.all([context.waitForEvent("page", { timeout: 30_000 }), enterInAddressBar(`  ${PROMPT} `, "newForegroundTab")]);
  await expect(chat).toHaveURL(new RegExp(`^${origin}/index\\.html#/[^/]+/[^/]+$`), { timeout: 30_000 });
  await expect(chat.getByText(PROMPT).first()).toBeVisible({ timeout: 30_000 });
  await expect(chat.getByText(REPLAY_REPLY)).toHaveCount(1, { timeout: 60_000 });
  await expect(chat.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
  chatUrl = chat.url();
  await chat.screenshot({ path: Path.join(evidenceDir, "omnibox-chat.png") });
  await chat.close();
});

test("paired: typing part of a chat's title suggests Continue, and choosing it opens that chat in this tab", async () => {
  let rows: ReadonlyArray<Suggestion> = [];
  await expect(async () => {
    rows = await typeInAddressBar("hello from");
    expect(rows.map((row) => row.content)).toEqual([`Continue: ${PROMPT}`]);
  }).toPass({ timeout: 30_000 });
  expect(rows[0]!.description).toBe(`Continue <match>${PROMPT}</match> <dim>· notes-project</dim>`);
  // Return on the row, in the tab the person is looking at.
  await page.bringToFront();
  await enterInAddressBar(rows[0]!.content, "currentTab");
  await expect(page).toHaveURL(chatUrl, { timeout: 30_000 });
  await expect(page.getByText(REPLAY_REPLY)).toHaveCount(1, { timeout: 60_000 });
  // Return on the keyword alone opens the app's chat list.
  await page.goto("about:blank");
  await page.bringToFront();
  await enterInAddressBar("", "currentTab");
  await expect(page).toHaveURL(`${origin}/index.html`, { timeout: 30_000 });
});
