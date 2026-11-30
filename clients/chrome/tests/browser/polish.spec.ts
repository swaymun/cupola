/**
 * Chrome-specific polish of T3's app and the upgrade screens, against a throwaway Cupola host
 * (tsHost.ts: Cupola's TypeScript entry with T3's server inside, T3's replay agent, no model).
 *
 * - The new tab's recent chats and composer show T3's data, and a recent chat opens.
 * - What Cupola hides from T3's app in Chrome (src/app/standIns.ts): Open in editor in the details
 *   panel, its item in the panel's menu and the files panel; Settings → SnapShots,
 *   Browser and Sharing & access (sidebar and search), and T3's Environments page, which is
 *   Cupola's Connections page (its rows are in pair-command.spec.ts); About → Mobile app; T3's remote
 *   access, relay, sharing and updater (EXT-HIDE-T3-REMOTE): Labs → Guest links and Linked
 *   environments, Diagnostics → OpenTelemetry export, Share with guest (chat list menu, command
 *   palette) even with guest links turned on at the computer, Use in another app (MCP), and T3's
 *   update pill.
 * - Settings → Threads → Import chats from T3 Code, and the "Moving your chats…" banner: against
 *   the real host, which has no T3 Code data here, the import says so and no banner shows (the
 *   upgrade is not served yet). The states this host cannot produce (a move running, an import of
 *   37 chats) are scripted at the page's own control messages (`chrome.runtime.sendMessage`), on a
 *   separate tab; a real import is t3-first-run.spec.ts, and the worker's reading of the host's
 *   answers is covered by extension/src/worker/host/upgrade.test.ts.
 *
 * Captures go to .local/evidence/EXT-POLISH/ui/ (the remote-access hides also to
 * .local/evidence/EXT-HIDE-T3-REMOTE/ui/).
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-POLISH/ui");
const PROJECT = "notes-project";
const FIRST_PROMPT = "Summarize the notes in this project";
const SECOND_PROMPT = "List the open questions";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
const pageLog: Array<string> = [];
let environmentId = "";
let firstChatId = "";

const remoteEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-HIDE-T3-REMOTE/ui");
const capture = (name: string, target: Page = page) => target.screenshot({ path: Path.join(evidenceDir, name) });
const captureRemote = (name: string, target: Page = page) =>
  target.screenshot({ path: Path.join(remoteEvidenceDir, name) });

/** One T3 call over the app page's own link socket (as t3-host.spec.ts sets up the host). */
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

/**
 * A tab whose upgrade and import control messages are answered by `answers` instead of the worker
 * (every other message still goes to the worker). `answers` can change while the tab is open.
 */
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
      if (typeof type === "string" && /^cupola\.(upgrade|t3import)\./.test(type)) {
        const answer = await scripted(type);
        if (answer !== null) return answer;
      }
      return send(message);
    };
  });
  return tab;
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  FS.mkdirSync(remoteEvidenceDir, { recursive: true });
  host = await startTsHost();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-polish-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));

  // Pair, as the first-run page does: the page's command, run on this computer.
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);

  // A Project with files, and T3's replay agent.
  await page.goto(`${origin}/index.html`);
  const created = await t3Call<{ workspaceRoot: string }>(page, "projects.createNew", { name: PROJECT });
  FS.writeFileSync(Path.join(created.workspaceRoot, "README.md"), "# Notes project\n\nA throwaway Project for Cupola's browser tests.\n");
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
  environmentId = (await t3Call<{ environment: { environmentId: string } }>(page, "server.getConfig", {})).environment.environmentId;
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  for (const open of context?.pages() ?? []) {
    await open.screenshot({ path: Path.join(evidenceDir, `failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("the new tab's composer offers the computer's Project and agent, and starts chats on T3", async () => {
  for (const prompt of [FIRST_PROMPT, SECOND_PROMPT]) {
    await page.goto("chrome://newtab/");
    await expect(page.getByTestId("newtab-project")).toHaveAttribute("aria-label", `Project: ${PROJECT}`, { timeout: 30_000 });
    if (prompt === FIRST_PROMPT) await capture("newtab-composer.png");
    await page.getByTestId("newtab-field").fill(prompt);
    await page.getByTestId("newtab-field").press("ControlOrMeta+Enter");
    await expect(page).toHaveURL(new RegExp(`${origin}/index.html#/${environmentId}/[^/]+$`), { timeout: 30_000 });
    // T3's replay agent (the computer's only agent) answers: the composer's pick reached T3.
    await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
    if (prompt === FIRST_PROMPT) firstChatId = decodeURIComponent(new URL(page.url()).hash.split("/").at(-1)!);
  }
});

test("the new tab lists the recent chats from T3, newest first, and one opens", async () => {
  await page.goto("chrome://newtab/");
  const recent = page.getByTestId("newtab-recent");
  await expect(recent).toHaveCount(2, { timeout: 30_000 });
  await expect(recent.nth(0)).toContainText(SECOND_PROMPT);
  await expect(recent.nth(1)).toContainText(FIRST_PROMPT);
  for (const row of [recent.nth(0), recent.nth(1)]) await expect(row).toContainText(`${PROJECT} · Test computer`);
  await expect(page.getByTestId("newtab-all-chats")).toBeVisible();
  // Nothing is being moved on this computer: no banner.
  await expect(page.getByTestId("moving-chats")).toHaveCount(0);
  await capture("newtab.png");
  await recent.nth(1).click();
  await expect(page).toHaveURL(`${origin}/index.html#/${encodeURIComponent(environmentId)}/${encodeURIComponent(firstChatId)}`);
  await expect(page.getByText(FIRST_PROMPT).first()).toBeVisible({ timeout: 30_000 });
});

test("a chat's details panel has no Open in editor, in the panel or its menu", async () => {
  await expect(page.getByText("Add project script")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("pre", { hasText: "clamp(12, 0, 10)" }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/^Open in /)).toHaveCount(0);
  await expect(page.locator("[data-open-favorite-editor]")).toHaveCount(0);
  await expect(page.getByTestId("moving-chats")).toHaveCount(0);
  await capture("chat-details.png");
  await page.getByText("Add project script").click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByText("Project scripts")).toBeVisible({ timeout: 10_000 });
  await expect(menu.getByText("Changes", { exact: true })).toBeVisible();
  await expect(menu.getByText("Open in editor")).toHaveCount(0);
  // Servers lists the dev servers a chat started and opens one as a tab (dev-servers.spec.ts).
  await expect(menu.getByText("Servers", { exact: true })).toBeVisible();
  await capture("chat-details-menu.png");
  await page.keyboard.press("Escape");
});

test("the files panel shows a file without Open in editor", async () => {
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByLabel("Open a surface").getByText("Files", { exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md" }).click({ timeout: 30_000 });
  await expect(page.getByText("A throwaway Project for Cupola's browser tests.").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("[data-open-favorite-editor]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Open in / })).toHaveCount(0);
  await capture("files.png");
  await page.getByRole("button", { name: "Toggle right panel" }).click();
});

test("Settings has no SnapShots, Browser, Environments or Sharing & access page, in the sidebar or search; Connections is Cupola's", async () => {
  await page.goto(`${origin}/index.html#/settings/general`);
  const nav = page.locator("[data-settings-nav], nav, aside").first();
  await expect(page.getByText("Threads", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  for (const shown of ["General", "Providers", "Projects", "Labs", "About"]) {
    await expect(page.getByText(shown, { exact: true }).first()).toBeVisible();
  }
  for (const hidden of ["SnapShots", "Browser", "Environments", "Sharing & access"]) {
    await expect(nav.getByText(hidden, { exact: true })).toHaveCount(0);
    await expect(page.getByText(hidden, { exact: true })).toHaveCount(0);
  }
  // T3's Environments page is Cupola's Connections page; the group heading of the same name is left
  // to screen readers, so the word shows once.
  await expect(page.locator('[data-settings-section="/settings/connections"]')).toHaveText("Connections");
  await expect(page.locator("h3", { hasText: /^Connections$/ })).toHaveClass(/sr-only/);
  await capture("settings-nav.png");
  await captureRemote("settings-nav.png");
  // The settings sidebar's own search (the chat list beside it has a "Search" field too).
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("snapshot");
  await expect(page.getByText("SnapShots", { exact: true })).toHaveCount(0);
  await search.fill("browser profiles");
  await expect(page.getByText("Browser profiles")).toHaveCount(0);
  // T3's network access, Tailscale, pairing links, authorized clients, T3 Connect, guest and
  // linked-environment toggles and telemetry export: none is offered by search either.
  for (const [query, title] of [
    ["network access", "Network access"],
    ["tailscale", "Tailscale HTTPS"],
    ["wsl", "WSL backend"],
    ["t3 connect", "T3 Connect"],
    ["guest links", "Guest links"],
    ["linked environments", "Linked environments"],
    ["opentelemetry", "OpenTelemetry export"],
    ["ssh", "Environments"],
    ["load balancing", "Load balancing"],
    ["pull request sharing", "Pull request sharing"],
  ] as const) {
    await search.fill(query);
    await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  }
  // Search finds the paired computer on the Connections page instead.
  await search.fill("forget");
  await expect(page.getByText("This computer", { exact: true })).toBeVisible();
  await capture("settings-search-this-computer.png");
  await search.fill("");
});

test("Settings → Labs has no Guest links or Linked environments, and Diagnostics no OpenTelemetry export", async () => {
  await page.goto(`${origin}/index.html#/settings/labs`);
  await expect(page.getByText("Boring sidebar (group by project)")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Suggest next prompt")).toBeVisible();
  await expect(page.getByText("Guest links", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Linked environments", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/T3 Connect/)).toHaveCount(0);
  await captureRemote("settings-labs.png");

  await page.goto(`${origin}/index.html#/settings/diagnostics`);
  await expect(page.getByText("Top Span Names")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("OpenTelemetry export")).toHaveCount(0);
  await captureRemote("settings-diagnostics.png");
});

test("Share with guest stays hidden even with guest links on at the computer; no MCP wizard or update pill", async () => {
  // Turned on as T3's own settings would be on a computer that used T3 Code before. With linked
  // environments on, upstream's composer lists the links (a refused peerLinks.list) and offers the
  // machines; the last test checks no such call was made. Share with guest also needs a scope this
  // browser's session lacks (access:write), so the stand-in is a second guard there.
  await t3Call(page, "server.updateSettings", {
    patch: { guestSharingEnabled: true, linkedEnvironmentsEnabled: true },
  });
  const chat = `${origin}/index.html#/${encodeURIComponent(environmentId)}/${encodeURIComponent(firstChatId)}`;
  await page.goto(chat);
  await expect(page.locator("pre", { hasText: "clamp(12, 0, 10)" }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Share with guest")).toHaveCount(0);
  // T3's update pill (Check for updates, Update everything) is not in the sidebar.
  await expect(page.getByRole("button", { name: /update/i })).toHaveCount(0);
  await captureRemote("chat.png");

  // The chat list's menu for this chat.
  await page.locator("[data-thread-item]").filter({ hasText: FIRST_PROMPT }).first().click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByText(/^(Rename|Pin|Archive)/).first()).toBeVisible({ timeout: 10_000 });
  await expect(menu.getByText("Share with guest")).toHaveCount(0);
  await captureRemote("chat-list-menu.png");
  await page.keyboard.press("Escape");

  // The command palette, at its root and when searched.
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog");
  await expect(palette.getByText("Restart agent session")).toBeVisible({ timeout: 10_000 });
  await expect(palette.getByText("Share with guest")).toHaveCount(0);
  await expect(palette.getByText(/in another app/)).toHaveCount(0);
  // Triage an issue starts an agent that files the problem with T3 Code's repository.
  await expect(palette.getByText("Triage an issue")).toHaveCount(0);
  await captureRemote("command-palette.png");
  for (const query of ["share", "guest", "mcp", "another app", "triage", "bug"]) {
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(query);
    await expect(palette.getByText("Share with guest")).toHaveCount(0);
    await expect(palette.getByText(/in another app/)).toHaveCount(0);
    await expect(palette.getByText("Triage an issue")).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
  // The composer, where linked machines would be offered as context.
  await page.getByRole("textbox").last().click();
  await page.keyboard.type("@READ");
  await expect(page.getByText("README.md").first()).toBeVisible({ timeout: 10_000 });
  await captureRemote("composer-mention.png");
  await page.keyboard.press("Escape");
  for (let typed = 0; typed < "@READ".length; typed += 1) await page.keyboard.press("Backspace");
  await t3Call(page, "server.updateSettings", {
    patch: { guestSharingEnabled: false, linkedEnvironmentsEnabled: false },
  });
});

test("the app asked the computer for none of T3's remote access, relay, sharing, preview, updater or telemetry calls", async () => {
  const log = (await page.evaluate(() => chrome.runtime.sendMessage("cupola.call-log"))) as ReadonlyArray<{
    kind: string;
    name: string;
    outcome: string;
  }>;
  const remote = log.filter(({ name }) =>
    /^(guestShare\.|peerLinks\.|cloud\.|preview\.|subscribePreviewEvents$|server\.(updateServer|updateServerWithProgress|commitDesktopUpdate|checkOtlpEndpoint)$|thread\.guest-)/.test(
      name,
    ),
  );
  expect(remote).toEqual([]);
});

test("Settings → About has no T3 phone app row", async () => {
  await page.goto(`${origin}/index.html#/settings/about`);
  await expect(page.getByText("Open source licenses").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Mobile app", { exact: true })).toHaveCount(0);
  await expect(page.getByText("iPhone and iPad")).toHaveCount(0);
  await capture("settings-about.png");
});

test("the privacy policy is Cupola's, in Settings → About and on the welcome page, and neither says usage data is collected", async () => {
  const POLICY = "https://getcupola.app/privacy";
  await page.goto(`${origin}/index.html#/settings/about`);
  const link = page.getByRole("link", { name: "View policy" });
  await expect(link).toHaveAttribute("href", POLICY, { timeout: 30_000 });
  await expect(page.getByText("How Cupola handles your data. It collects no usage data.")).toBeVisible();
  await expect(page.getByText(/anonymous usage data/)).toHaveCount(0);
  await capture("settings-about-privacy.png");
  await page.goto(`${origin}/index.html#/welcome`);
  await expect(page.getByText("Cupola collects no usage data.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("link", { name: "privacy policy" })).toHaveAttribute("href", POLICY);
  await expect(page.getByText(/anonymous usage data|opt out/)).toHaveCount(0);
  await capture("welcome-privacy.png");
});

test("Settings → Threads offers Import chats from T3 Code, and says this computer has none", async () => {
  await page.goto(`${origin}/index.html#/settings/threads`);
  const row = page.getByText("Import chats from T3 Code");
  await row.scrollIntoViewIfNeeded({ timeout: 30_000 });
  await expect(row).toBeVisible();
  // The throwaway host's HOME has no ~/.t3: the row says so, and the button is off.
  const status = page.getByTestId("t3-import-status");
  await expect(status).toHaveAttribute("data-state", "unavailable", { timeout: 30_000 });
  await expect(status).toHaveText("T3 Code has no chats on this computer.");
  await expect(page.getByTestId("t3-import")).toBeDisabled();
  await expect(page.getByTestId("moving-chats")).toHaveCount(0);
  await capture("settings-import-unavailable.png");
});

test("scripted: an import runs with its count and says how many chats came in", async () => {
  const answers: Record<string, unknown> = { "cupola.t3import.status": { state: "ready" } };
  const tab = await scriptedTab(answers);
  await tab.goto(`${origin}/index.html#/settings/threads`);
  await tab.getByText("Import chats from T3 Code").scrollIntoViewIfNeeded({ timeout: 30_000 });
  const status = tab.getByTestId("t3-import-status");
  await expect(status).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(status).toContainText("safe to run again");
  await capture("settings-import-ready.png", tab);
  answers["cupola.t3import.start"] = { state: "running", done: 3, total: 40 };
  answers["cupola.t3import.status"] = { state: "running", done: 3, total: 40 };
  await tab.getByTestId("t3-import").click();
  await expect(status).toHaveText("Importing… 3 of 40", { timeout: 10_000 });
  await expect(tab.getByTestId("t3-import")).toBeDisabled();
  await capture("settings-import-running.png", tab);
  answers["cupola.t3import.status"] = { state: "done", imported: 37, skipped: 3 };
  await expect(status).toHaveText("Imported 37 chats from T3 Code; 3 were already in Cupola.", { timeout: 10_000 });
  await expect(tab.getByTestId("t3-import")).toHaveText("Import again");
  await expect(tab.getByTestId("t3-import")).toBeEnabled();
  await capture("settings-import-done.png", tab);
  await tab.close();
});

test("scripted: the app and the new tab show Moving your chats… n of m, then that they are here", async () => {
  const answers: Record<string, unknown> = { "cupola.upgrade.status": { state: "running", done: 412, total: 1280 } };
  const tab = await scriptedTab(answers);
  await tab.goto(`${origin}/index.html#/${encodeURIComponent(environmentId)}/${encodeURIComponent(firstChatId)}`);
  const banner = tab.getByTestId("moving-chats");
  await expect(banner).toHaveText("Moving your chats… 412 of 1,280", { timeout: 30_000 });
  await expect(banner).toHaveAttribute("role", "status");
  await expect(tab.getByText(FIRST_PROMPT).first()).toBeVisible({ timeout: 30_000 });
  await expect(tab.locator("pre", { hasText: "clamp(12, 0, 10)" }).first()).toBeVisible({ timeout: 30_000 });
  await capture("banner-app.png", tab);
  answers["cupola.upgrade.status"] = { state: "running", done: 977, total: 1280 };
  await expect(banner).toHaveText("Moving your chats… 977 of 1,280", { timeout: 10_000 });
  answers["cupola.upgrade.status"] = { state: "done" };
  await expect(banner).toHaveText("Your chats are here.", { timeout: 10_000 });
  await expect(banner).toHaveCount(0, { timeout: 15_000 });

  answers["cupola.upgrade.status"] = { state: "running", done: 412, total: 1280 };
  await tab.goto("chrome://newtab/");
  await expect(tab.getByTestId("moving-chats")).toHaveText("Moving your chats… 412 of 1,280", { timeout: 30_000 });
  await expect(tab.getByTestId("newtab-recent")).toHaveCount(2, { timeout: 30_000 });
  await capture("banner-newtab.png", tab);
  await tab.close();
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
