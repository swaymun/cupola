/**
 * The Chrome Web Store images, captured from the real extension at exactly 1280x800 on fixture data:
 * a throwaway Cupola host (tests/browser/tsHost.ts: Cupola's TypeScript entry with T3's server
 * inside, a temporary home, loopback only, telemetry off) and T3's replay agent playing
 * store_transcript.ndjson, a hand-written turn (no model). Nothing here reads the owner's data.
 *
 *   bash clients/chrome/scripts/store-images.sh   (builds nothing; run `bun run build` first)
 *
 * Raw captures go to .local/evidence/CWS-KIT/ui/; store-images.sh copies the chosen ones, and the
 * promo tile rendered here, into distribution/chrome-store/images/. Not part of `test:browser`.
 */
import { execFileSync } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs, extensionDir } from "../browser/extension.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "../browser/tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/CWS-KIT/ui");
const iconPath = Path.resolve(import.meta.dirname, "../../extension/icons/icon-128.png");
const TRANSCRIPT = Path.join(import.meta.dirname, "store_transcript.ndjson");
const SIZE = { width: 1280, height: 800 };
const PROJECT = "recipe-box";
const PROMPT = "Add a search box that filters recipes by ingredient";
const SECOND_PROMPT = "Make the recipe cards show cooking time";
const FINAL_LINE = "Want me to add a test for recipes with no ingredients?";

test.describe.configure({ mode: "serial" });
test.setTimeout(300_000);

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let scratch: string;
let environmentId = "";
let workspace = "";
const problems: Array<string> = [];

/** Waits until no animation or transition runs on the page, so a capture is not mid-fade. */
const settled = (target: Page) =>
  target.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"), undefined, {
    timeout: 20_000,
  });

const capture = (name: string, target: Page = page) => target.screenshot({ path: Path.join(evidenceDir, name) });

/** One T3 call over the app page's own link socket (as tests/browser/t3-host.spec.ts sets up the host). */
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
 * A time zone where it is mid-morning now, so the new tab's clock reads like a working day; the
 * chats' times stay real ("now").
 */
function morningTimeZone(): string {
  const zones = ["America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "America/Sao_Paulo",
    "Atlantic/Azores", "Europe/London", "Europe/Berlin", "Europe/Athens", "Europe/Moscow", "Asia/Dubai", "Asia/Karachi",
    "Asia/Dhaka", "Asia/Bangkok", "Asia/Shanghai", "Asia/Tokyo", "Australia/Brisbane", "Pacific/Noumea",
    "Pacific/Auckland", "Pacific/Tongatapu", "Pacific/Honolulu", "America/Anchorage"];
  const hour = (zone: string) =>
    Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
  return zones.find((zone) => hour(zone) >= 9 && hour(zone) <= 11) ?? "America/Los_Angeles";
}

/** T3's replay agent, copied with the store's turn as its first scenario; upstream's file is not changed. */
function storeAgent(dir: string): string {
  const agent = Path.join(dir, "agent", Path.basename(REPLAY_AGENT));
  FS.mkdirSync(Path.join(dir, "agent", "dev-replay"), { recursive: true });
  // The scenario's name is the model name the composer shows; "Showcase" means nothing to a reader.
  FS.writeFileSync(agent, FS.readFileSync(REPLAY_AGENT, "utf8").replace('name: "Showcase"', 'name: "Default"'));
  FS.copyFileSync(TRANSCRIPT, Path.join(dir, "agent", "dev-replay", "showcase_transcript.ndjson"));
  return agent;
}

const git = (...args: Array<string>) =>
  execFileSync("git", ["-c", "user.name=Cupola", "-c", "user.email=store@cupola.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: workspace,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "pipe",
  });

/** The Project's files on the throwaway computer, committed, so the diff panel shows only the agent's change. */
function writeProject(): void {
  const files: Record<string, string> = {
    "README.md": "# Recipe box\n\nRecipes you cook often, searchable by title and ingredient.\n",
    "package.json": '{\n  "name": "recipe-box",\n  "private": true,\n  "scripts": { "test": "vitest run" }\n}\n',
    "src/recipes.ts":
      "export interface Recipe {\n  title: string;\n  ingredients: string[];\n}\n\nexport const recipes: Recipe[] = [\n  { title: \"Pesto pasta\", ingredients: [\"basil\", \"pine nuts\", \"parmesan\", \"pasta\"] },\n  { title: \"Caprese salad\", ingredients: [\"tomato\", \"mozzarella\", \"basil\"] },\n  { title: \"Shakshuka\", ingredients: [\"eggs\", \"tomato\", \"cumin\", \"pepper\"] },\n];\n",
    "src/search.ts":
      'import type { Recipe } from "./recipes";\n\nexport function byTitle(recipes: Recipe[], query: string): Recipe[] {\n  const q = query.trim().toLowerCase();\n  return recipes.filter((recipe) => recipe.title.toLowerCase().includes(q));\n}\n',
  };
  for (const [name, text] of Object.entries(files)) {
    FS.mkdirSync(Path.dirname(Path.join(workspace, name)), { recursive: true });
    FS.writeFileSync(Path.join(workspace, name), text);
  }
  if (!FS.existsSync(Path.join(workspace, ".git"))) git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "Recipe box");
  // The agent's edit, as the replayed turn describes it (the replay agent itself writes nothing).
  FS.appendFileSync(
    Path.join(workspace, "src/search.ts"),
    '\nexport function byIngredient(recipes: Recipe[], query: string): Recipe[] {\n  const q = query.trim().toLowerCase();\n  if (q === "") return recipes;\n  return recipes.filter((recipe) =>\n    recipe.ingredients.some((item) => item.toLowerCase().includes(q)),\n  );\n}\n',
  );
}

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-store-images-"));
  host = await startTsHost({ hostName: "Studio" });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-store-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: SIZE,
    deviceScaleFactor: 1,
    colorScheme: "light",
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: morningTimeZone(),
    args: extensionArgs(),
  });
  context.on("request", (request) => {
    const url = request.url();
    if (!/^(chrome-extension|data|blob|chrome|about|devtools):/.test(url)) problems.push(`network: ${request.method()} ${url}`);
  });
  page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`pageerror: ${String(error)}`));
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (scratch) FS.rmSync(scratch, { recursive: true, force: true });
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`host output (tail):\n${host?.output().slice(-3000)}`);
  for (const open of context?.pages() ?? []) {
    console.log(`page ${open.url()}:\n${(await open.locator("body").innerText().catch(() => "(gone)")).slice(0, 3000)}`);
    await open.screenshot({ path: Path.join(evidenceDir, `failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test("pair with the throwaway computer", async () => {
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/pair.html`);
  const offer = await host.api<{ url: string }>("POST", "/api/v1/pairing/offers", {});
  await page.getByText("Cupola uses another port on this computer").click();
  await page.getByTestId("pair-port").fill(String(host.port));
  await page.getByTestId("pair-link").fill(offer.url);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.locator("main")).toContainText("type this code and press Return", { timeout: 30_000 });
  const verification = (await page.getByTestId("pair-verification").innerText()).trim();
  await capture("raw-pair-code.png");
  const pending = await host.api<ReadonlyArray<{ deviceId: string }>>("GET", "/api/v1/pairing/pending");
  await host.api("POST", `/api/v1/pairing/pending/${pending[0]!.deviceId}/confirm`, { code: verification });
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await capture("raw-pair-connected.png");
});

test("a Project and the replay agent on the computer", async () => {
  await page.goto(`${origin}/index.html`);
  const created = await t3Call<{ workspaceRoot: string }>(page, "projects.createNew", { name: PROJECT });
  workspace = created.workspaceRoot;
  writeProject();
  await t3Call(page, "server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "devReplay",
      instance: {
        driver: "acpRegistry",
        displayName: "Agent",
        config: { source: "local", commandPath: hostNode(), commandArgs: [storeAgent(scratch)] },
      },
    },
  });
  const config = await t3Call<{ environment: { environmentId: string } }>(page, "server.getConfig", {});
  environmentId = config.environment.environmentId;
  await page.reload();
  await expect(page.getByText(PROJECT).first()).toBeVisible({ timeout: 30_000 });
});

test("a chat from the new tab streams the agent's turn", async () => {
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-project")).toHaveText(PROJECT, { timeout: 30_000 });
  const field = page.getByTestId("newtab-field");
  await field.fill(PROMPT);
  await field.press("ControlOrMeta+Enter");
  await expect(page).toHaveURL(new RegExp(`${origin}/index.html#/${environmentId}/[^/]+$`), { timeout: 30_000 });
  await expect(page.getByText(FINAL_LINE)).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByText(/^Worked for /)).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("[data-thread-item]").filter({ hasText: PROMPT })).not.toContainText("Working", { timeout: 30_000 });
  // The details card names the machine this rig runs on (T3's environment label), not a person's computer.
  await page.getByRole("button", { name: "Toggle thread details panel" }).click();
  await expect(page.getByText("Add project script")).toHaveCount(0);
  await settled(page);
  await capture("raw-chat.png");
});

test("the diff panel beside the chat", async () => {
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByLabel("Open a surface").getByText("Diff", { exact: true }).click();
  await expect(page.getByText("src/search.ts").last()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Expand src/search.ts" }).click();
  await expect(page.getByText("recipe.ingredients.some").last()).toBeVisible({ timeout: 30_000 });
  // Without the sidebar the chat column is wide enough to show the whole turn beside the diff.
  await page.getByRole("button", { name: "Toggle main sidebar" }).click();
  await page.mouse.move(1260, 780);
  await settled(page);
  await capture("raw-chat-diff.png");
});

test("a second chat in its own Project, and the new tab's recent chats", async () => {
  await page.goto("chrome://newtab/");
  const field = page.getByTestId("newtab-field");
  await expect(page.getByTestId("newtab-project")).toHaveText(PROJECT, { timeout: 30_000 });
  await field.fill(SECOND_PROMPT);
  await field.press("ControlOrMeta+Enter");
  await expect(page.getByText(FINAL_LINE)).toHaveCount(1, { timeout: 60_000 });
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-project")).toHaveText(PROJECT, { timeout: 30_000 });
  await expect(page.getByText(PROMPT).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(SECOND_PROMPT).first()).toBeVisible({ timeout: 30_000 });
  await settled(page);
  await capture("raw-newtab.png");
});

test("the Small promo tile, rendered from the icon", async () => {
  const tile = await context.newPage();
  await tile.setViewportSize({ width: 440, height: 280 });
  const icon = `data:image/png;base64,${FS.readFileSync(iconPath).toString("base64")}`;
  // The app's own typeface (Inter, bundled in the build).
  const assets = Path.join(extensionDir, "assets");
  const interFile = FS.readdirSync(assets).find((name) => /^inter-latin-wght-normal-.*\.woff2$/.test(name));
  expect(interFile).toBeDefined();
  const inter = `data:font/woff2;base64,${FS.readFileSync(Path.join(assets, interFile!)).toString("base64")}`;
  await tile.setContent(`<!doctype html><html><head><style>
    @font-face { font-family: "Inter"; src: url(${inter}) format("woff2"); font-weight: 100 900; }
    html, body { margin: 0; width: 440px; height: 280px; overflow: hidden; }
    body { background: linear-gradient(160deg, #5d9bd6 0%, #8ab9e4 100%); font-family: "Inter", "DejaVu Sans", sans-serif;
      display: flex; align-items: center; gap: 22px; padding: 0 36px; box-sizing: border-box; color: #fff; }
    img { width: 112px; height: 112px; border-radius: 25px; box-shadow: 0 6px 18px rgba(20, 50, 90, 0.28); }
    h1 { margin: 0 0 8px; font-size: 44px; font-weight: 700; letter-spacing: -0.5px; }
    p { margin: 0; font-size: 19px; line-height: 1.3; color: rgba(255, 255, 255, 0.95); }
  </style></head><body><img src="${icon}" alt=""><div><h1>Cupola</h1><p>The agents on your computer, in every Chrome tab.</p></div></body></html>`);
  await tile.evaluate(() => document.fonts.ready);
  expect(await tile.evaluate(() => document.fonts.check('700 44px "Inter"'))).toBe(true);
  await tile.screenshot({ path: Path.join(evidenceDir, "raw-promo-small.png") });
  await tile.close();
});

test("nothing but the computer on loopback was asked, and no page failed", async () => {
  // Allowed: the paired computer, the pairing page's first-run check on the default port, and the
  // link addresses (*.cupola.invalid) the worker answers over the sealed channel.
  const allowed = [`http://127.0.0.1:${host.port}/`, "http://127.0.0.1:3777/healthz", "http://127.0.0.1:3777/api/v1/pairing/claim"];
  const unexpected = problems.filter((problem) => {
    const url = /^network: [A-Z]+ (\S+)$/.exec(problem)?.[1];
    if (url === undefined) return true;
    return !(allowed.some((prefix) => url.startsWith(prefix)) || /^https?:\/\/[a-z0-9-]+\.cupola\.invalid\//.test(url));
  });
  expect(unexpected).toEqual([]);
});
