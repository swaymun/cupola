/**
 * What a chat asks of a person, in T3's own chat tab against a throwaway Cupola host (tsHost.ts):
 * an approval approved and one declined, a question answered, a run stopped, and a command typed
 * in the terminal panel. The agent is T3's replay agent (recorded turns, no model): its
 * "Write approval" and "Question" scenarios ask, and "Showcase" runs long enough to stop.
 *
 * An approval's answer and a question's answer are `runtime-request.respond`, which the computer
 * forwards to T3 only with this browser's signature (docs/protocol/RPC.md, "Approval signature";
 * extension/src/worker/host/approval.ts). Unsigned, the computer refuses it and the chat stays at
 * "Waiting for approval".
 *
 * Captures go to .local/evidence/EXT-BUGHUNT/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { CALL_LOG_REQUEST, type CallLogEntry } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-BUGHUNT/ui");
const PROJECT = "notes-project";
/** The command the replay agent's "Write approval" scenario asks to run. */
const APPROVAL_COMMAND = "printf 'codex app-server approval fixture' > .codex-probe-write-action.txt";
const REFUSED_SENTENCE = "Answer this request on a paired device that can sign it.";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let workspaceRoot = "";
const pageLog: Array<string> = [];

const capture = (name: string) => page.screenshot({ path: Path.join(evidenceDir, name) });

/** One T3 call from the app page over its own link socket (the sealed channel's `t3.socket`). */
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

/** A new chat's draft in T3's app, with one of the replay agent's scenarios as its model. */
async function draftWith(scenario: string): Promise<void> {
  await page.goto(`${origin}/index.html`);
  await expect(page.locator("[data-draft-project-trigger]").first()).toBeVisible({ timeout: 30_000 });
  await page.locator("[data-chat-composer-footer] .group\\/model-trigger").first().click();
  await expect(page.getByPlaceholder("Search models...")).toBeVisible({ timeout: 10_000 });
  await page.keyboard.type(scenario);
  await page.getByRole("option", { name: new RegExp(scenario) }).first().click();
  await expect(page.locator("[data-chat-composer-footer] .group\\/model-trigger").first()).toContainText(scenario, { timeout: 10_000 });
  // The picker stays open for its effort column; close it before the composer is used.
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("Search models...")).toHaveCount(0, { timeout: 10_000 });
}

/** T3's permissions chip: Supervised asks before a command runs. */
async function supervised(): Promise<void> {
  const chip = page.locator("[data-composer-context-control][aria-label^='Permissions:']").first();
  await chip.click();
  await page.locator("[data-composer-permissions] [role=menuitemradio]").first().click();
  await expect(chip).toHaveAttribute("aria-label", "Permissions: Supervised", { timeout: 10_000 });
}

async function send(text: string): Promise<void> {
  await page.locator('[data-testid="composer-editor"]').click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(page.getByText(text).first()).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost();
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-flows-"));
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
  console.log(`call log:\n${JSON.stringify(await callLog().catch(() => null))}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `chat-flows-failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("an approval: the command waits, Approve lets the agent go on, and the computer took this browser's signature", async () => {
  await draftWith("Write approval");
  await supervised();
  await send("Please write the file");
  await expect(page.getByText("Waiting for approval")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(APPROVAL_COMMAND).first()).toBeVisible();
  await capture("approval-waiting.png");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  // The agent goes on with its recorded turn and finishes it.
  await expect(page.getByText("Created the requested probe file.")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Waiting for approval")).toHaveCount(0);
  await expect(page.getByText(REFUSED_SENTENCE)).toHaveCount(0);
  await capture("approval-approved.png");
  const respond = (await callLog()).filter((entry) => entry.kind === "rpc" && entry.name === "runtime-request.respond");
  expect(respond.map((entry) => entry.outcome)).toEqual(["answered"]);
});

test("an approval declined: the run ends without the agent's write", async () => {
  await draftWith("Write approval");
  await supervised();
  await send("Please write it again");
  await expect(page.getByText("Waiting for approval")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Waiting for approval")).toHaveCount(0);
  await expect(page.getByText("Created the requested probe file.")).toHaveCount(0);
  await expect(page.getByText(REFUSED_SENTENCE)).toHaveCount(0);
  await capture("approval-declined.png");
});

test("a question: choosing an option answers it and the agent finishes", async () => {
  await draftWith("Question");
  await send("Ask me something");
  await expect(page.getByText("Input requested")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Should this fixture prefer strict schemas or UI flexibility?")).toBeVisible();
  await capture("question-asked.png");
  await page.getByRole("button", { name: /UI flexibility/ }).click();
  await expect(page.getByText("plan questions fixture complete")).toBeVisible({ timeout: 60_000 });
  // The answer shows beside its question in the timeline.
  await expect(page.getByText("UI flexibility").first()).toBeVisible();
  await expect(page.getByText(REFUSED_SENTENCE)).toHaveCount(0);
  await capture("question-answered.png");
  const refused = (await callLog()).filter((entry) => entry.kind === "rpc" && entry.outcome === "refused");
  expect(refused).toEqual([]);
});

test("Stop generation ends a run that is streaming", async () => {
  await draftWith("Showcase");
  await send("Give me the tour");
  const stop = page.getByRole("button", { name: "Stop generation" });
  await expect(stop).toBeVisible({ timeout: 60_000 });
  await stop.click();
  await expect(page.getByText("Run interrupted")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Stop generation" })).toHaveCount(0, { timeout: 30_000 });
  await capture("run-stopped.png");
});

test("the terminal panel runs a command in the Project's folder on the computer", async () => {
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByLabel("Open a surface").getByText("Terminal", { exact: true }).click();
  await expect(page.getByText("Terminal 1")).toBeVisible({ timeout: 30_000 });
  // The terminal draws on a canvas, so the proof is on the computer: the command wrote this file.
  const marker = Path.join(workspaceRoot, "terminal-check.txt");
  await expect(async () => {
    await page.locator(".xterm-helper-textarea, .xterm, canvas").first().click();
    await page.keyboard.type("echo cupola-$((40+2)) > terminal-check.txt\n");
    await expect.poll(() => (FS.existsSync(marker) ? FS.readFileSync(marker, "utf8").trim() : ""), { timeout: 10_000 }).toBe("cupola-42");
  }).toPass({ timeout: 60_000 });
  await capture("terminal.png");
});

test("the chats logged no error", async () => {
  const errors = pageLog.filter(
    (line) =>
      line.startsWith("error:") &&
      // The pairing page's first-run check against the default port, and the test host's answer to its probe claim.
      !line.includes("ERR_CONNECTION_REFUSED") &&
      !line.includes("status of 422") &&
      // T3's asset addresses name the link address (assets are not served over the channel yet).
      !line.includes("ERR_NAME_NOT_RESOLVED"),
  );
  expect(errors).toEqual([]);
});
