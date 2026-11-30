/**
 * A chat's dev servers in Chrome (W18-CHROME-DEV-SERVERS), against a throwaway Cupola host
 * (tsHost.ts: Cupola's TypeScript entry with T3's server inside, T3's replay agent, no model).
 *
 * A chat starts `python3 -m http.server` in its terminal on the computer. T3 finds the listener and
 * ties it to the chat; the computer lists it to this browser (`subscribeDiscoveredLocalServers`, on
 * the host's browser allow-list), so the chat's details panel shows it under Servers. Clicking it
 * opens the server's localhost address as a Chrome tab beside the chat (src/app/openDiscoveredPort.ts)
 * instead of T3's Playwright preview, which stays refused (`preview.*`), as does stopping it: no stop
 * button shows.
 *
 * Captures go to .local/evidence/W18-CHROME-DEV-SERVERS/ui/ (CUPOLA_EVIDENCE_LABEL prefixes them,
 * "after" by default; a run against the extension built before this change is labelled "before").
 */
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { CALL_LOG_REQUEST, type CallLogEntry } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-DEV-SERVERS/ui");
const label = process.env.CUPOLA_EVIDENCE_LABEL ?? "after";
const PROJECT = "site-project";
const PROMPT = "Serve this folder";
const MARKER = "cupola-dev-server-marker.txt";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let workspaceRoot = "";
let port = 0;
const pageLog: Array<string> = [];

const capture = (name: string, target: Page = page) =>
  target.screenshot({ path: Path.join(evidenceDir, `${label}-${name}`) });

/** A loopback port nothing listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

/** One T3 call over the app page's own link socket (as polish.spec.ts sets up the host). */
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

/** Whether something answers HTTP on the port, from this computer. */
const answers = (url: string): Promise<boolean> =>
  fetch(url).then(
    (response) => response.ok,
    () => false,
  );

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-dev-servers-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: extensionArgs(),
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  workspaceRoot = (await t3Call<{ workspaceRoot: string }>(page, "projects.createNew", { name: PROJECT })).workspaceRoot;
  FS.writeFileSync(Path.join(workspaceRoot, MARKER), "served by the chat's dev server\n");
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
  port = await freePort();
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`call log:\n${JSON.stringify(await callLog().catch(() => null))}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  for (const [index, open] of (context?.pages() ?? []).entries()) {
    await open.screenshot({ path: Path.join(evidenceDir, `${label}-failure-${index}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("a chat that starts python3 -m http.server in its terminal lists it under Servers in its details panel", async () => {
  // A chat: the computer's only agent (the replay agent) answers.
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-project")).toHaveAttribute("aria-label", `Project: ${PROJECT}`, { timeout: 30_000 });
  await page.getByTestId("newtab-field").fill(PROMPT);
  await page.getByTestId("newtab-field").press("ControlOrMeta+Enter");
  await expect(page).toHaveURL(new RegExp(`${origin}/index.html#/[^/]+/[^/]+$`), { timeout: 30_000 });
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });

  // The chat's terminal starts the server in the Project's folder on the computer.
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByLabel("Open a surface").getByText("Terminal", { exact: true }).click();
  await expect(page.getByText("Terminal 1")).toBeVisible({ timeout: 30_000 });
  const url = `http://127.0.0.1:${port}/`;
  await expect(async () => {
    await page.locator(".xterm-helper-textarea, .xterm, canvas").first().click();
    await page.keyboard.type(`python3 -m http.server ${port} --bind 127.0.0.1\n`);
    await expect.poll(() => answers(url), { timeout: 10_000 }).toBe(true);
  }).toPass({ timeout: 60_000 });
  // The terminal stays open beside the chat; the details panel is the chat's column on the right.
  await page.getByRole("button", { name: "Toggle right panel" }).click();

  const servers = page.getByRole("region", { name: "Servers" }).or(page.locator("section[aria-labelledby='thread-details-servers-heading']"));
  const row = servers.getByText(`localhost:${port}`, { exact: true });
  try {
    await expect(row).toBeVisible({ timeout: 45_000 });
  } finally {
    await capture("details-servers.png");
  }
  // Who started it, and T3's process name, under the address.
  await expect(servers.getByText(/Terminal · python/)).toBeVisible();
  // Stopping it is preview.stopLocalServer, which the computer refuses to a browser: no stop button.
  await expect(page.getByRole("button", { name: `Stop localhost:${port}` })).toHaveCount(0);
  await row.hover();
  // Its tooltip says where it opens (there is no browser panel in Chrome).
  await expect(page.getByText("Open in a new tab", { exact: true })).toBeVisible({ timeout: 10_000 });
});

test("clicking a server opens it as a Chrome tab beside the chat, not in T3's preview", async () => {
  const servers = page.locator("section[aria-labelledby='thread-details-servers-heading']");
  const opened = context.waitForEvent("page", { timeout: 30_000 });
  await servers.getByText(`localhost:${port}`, { exact: true }).click();
  const tab = await opened;
  await tab.waitForLoadState("domcontentloaded", { timeout: 30_000 });
  expect(new URL(tab.url()).port).toBe(String(port));
  expect(["localhost", "127.0.0.1"]).toContain(new URL(tab.url()).hostname);
  // python3's directory listing of the Project's folder, marker file included.
  await expect(tab.getByText(MARKER)).toBeVisible({ timeout: 20_000 });
  await capture("server-tab.png", tab);
  FS.writeFileSync(Path.join(evidenceDir, `${label}-server-tab-url.txt`), `${tab.url()}\n`);
  // No error toast in the chat, and nothing was refused or sent to T3's preview.
  await expect(page.getByText("Unable to open preview")).toHaveCount(0);
  const log = await callLog();
  expect(log.filter((entry) => entry.kind === "rpc" && entry.outcome === "refused")).toEqual([]);
  expect(log.filter((entry) => entry.kind === "rpc" && /^preview\.(open|stopLocalServer)$/.test(entry.name))).toEqual([]);
  await tab.close();
});
