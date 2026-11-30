/**
 * Usage limits for every connected provider, against a throwaway Cupola host (tsHost.ts):
 * `GET /api/v1/account/usage` lists each installed provider with the windows its own harness gave
 * T3 (cupola/modules/host-status/src/usage.ts), and the Usage button beside Settings opens T3's
 * Usage page with the same limits.
 *
 * Codex is a stand-in on the host's PATH (fakeCodex.mjs) that T3's own Codex probe reads, so its
 * windows travel T3's real path (`account/rateLimits/read` -> provider `usageLimits` -> its
 * provider snapshot). T3's replay agent (an ACP agent with no usage) is listed unavailable, and
 * Claude, not installed here, is not listed. No model call, no sign-in.
 *
 * Captures and the route's answer go to .local/evidence/W18-USAGE-ALL-PROVIDERS/ (USAGE_EVIDENCE_TAG
 * names the run, `after` by default).
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-USAGE-ALL-PROVIDERS/chrome");
const runTag = process.env.USAGE_EVIDENCE_TAG || "after";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let bin: string;
const pageLog: Array<string> = [];

interface UsageRow {
  readonly instanceId: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly windows: ReadonlyArray<{ readonly id: string; readonly usedPercent: number; readonly resetsAt?: number }>;
}

/** The route as the owner reads it: status and body, whatever the status. */
async function usage(query = ""): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`http://127.0.0.1:${host.port}/api/v1/account/usage${query}`, {
    headers: { "x-wonder-loopback-capability": host.capability },
    signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, text: await response.text() };
}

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

const capture = (name: string) => page.screenshot({ path: Path.join(evidenceDir, `${runTag}-${name}`) });

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  bin = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-usage-bin-"));
  FS.writeFileSync(
    Path.join(bin, "codex"),
    `#!/bin/sh\nexec ${JSON.stringify(hostNode())} ${JSON.stringify(Path.join(import.meta.dirname, "fakeCodex.mjs"))} "$@"\n`,
    { mode: 0o755 },
  );
  host = await startTsHost({
    env: { PATH: [bin, Path.dirname(hostNode()), "/usr/bin", "/bin"].join(Path.delimiter) },
  });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-usage-"));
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
  // A Project, so the app opens on its chats (with the sidebar) instead of the first-run welcome.
  await t3Call(page, "projects.createNew", { name: "usage-project" });
  await t3Call(page, "server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "devReplay",
      instance: { driver: "acpRegistry", displayName: "Replay agent", config: { source: "local", commandPath: hostNode(), commandArgs: [REPLAY_AGENT] } },
    },
  });
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`host output (tail):\n${host?.output().slice(-4000)}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `${runTag}-failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (bin) FS.rmSync(bin, { recursive: true, force: true });
});

test("the usage route lists each connected provider's own windows, and one without usage as unavailable", async () => {
  // T3 probes its providers once it starts; wait for Codex's windows and the replay agent's row.
  let last = { status: 0, text: "" };
  await expect
    .poll(
      async () => {
        last = await usage();
        if (last.status !== 200) return `status ${last.status}`;
        const rows = (JSON.parse(last.text) as { providers: ReadonlyArray<UsageRow> }).providers;
        const codex = rows.find((row) => row.instanceId === "codex");
        const replay = rows.find((row) => row.instanceId === "devReplay");
        return codex?.available === true && codex.windows.length === 2 && replay !== undefined ? "ready" : last.text;
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toBe("ready")
    .finally(() => FS.writeFileSync(Path.join(evidenceDir, `${runTag}-account-usage.json`), `${last.status}\n${last.text}\n`));

  const rows = (JSON.parse(last.text) as { providers: ReadonlyArray<UsageRow> }).providers;
  const codex = rows.find((row) => row.instanceId === "codex")!;
  expect(codex.windows.map((window) => [window.id, window.usedPercent])).toEqual([
    ["primary", 27],
    ["secondary", 41],
  ]);
  expect(codex.windows.every((window) => typeof window.resetsAt === "number" && window.resetsAt > Date.now())).toBe(true);
  const replay = rows.find((row) => row.instanceId === "devReplay")!;
  expect([replay.available, replay.unavailableReason, replay.windows]).toEqual([false, "unsupported", []]);
  expect(rows.some((row) => row.instanceId === "claudeAgent")).toBe(false);

  // The phone's family shape, which the orch usage guard also reads.
  const family = await usage("?agentFamily=codex");
  FS.writeFileSync(Path.join(evidenceDir, `${runTag}-account-usage-codex.json`), `${family.status}\n${family.text}\n`);
  expect(family.status).toBe(200);
  expect((await usage("?agentFamily=claude")).status).toBe(503);
});

test("the Usage button beside Settings opens each provider's limits", async () => {
  await page.goto(`${origin}/index.html`);
  const button = page.getByRole("button", { name: "Usage", exact: true }).first();
  await expect(button).toBeVisible({ timeout: 30_000 });
  await capture("sidebar.png");
  await button.click();
  await expect(page).toHaveURL(/\/usage/, { timeout: 10_000 });
  // T3's limits section names the provider and its windows.
  await expect(page.getByText("Codex").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Session/).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Weekly/).first()).toBeVisible({ timeout: 30_000 });
  await capture("usage-page.png");
  await page.setViewportSize({ width: 1360, height: 1600 });
  await capture("usage-page-full.png");
  await page.setViewportSize({ width: 1360, height: 860 });
});
