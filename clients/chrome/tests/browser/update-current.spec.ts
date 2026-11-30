/**
 * A computer that is already on the newest Cupola is offered nothing (the owner's capture of
 * 2026-11-20: "Cupola 1.0.259 is available. This computer runs Cupola 0.1.0"; the public feed
 * still ended at the retired Rust host's 1.0.259 while the computer ran 2.0.6).
 *
 * - A throwaway host that is a release (from source started as 2.0.6, or a packaged Cupola.app with
 *   `CUPOLA_TEST_PACKAGED_APP`, tsHost.ts), whose loopback feed offers the older 1.0.259: no update
 *   pill, and Settings → About shows the computer's own version as up to date, with no command.
 * - A host run from source: About says it is a development build; no pill, no version notice.
 *
 * Captures go to .local/evidence/FIX-UPDATE-VERSION/ui/.
 */
import * as FS from "node:fs";
import * as Http from "node:http";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs, extensionDir } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { packagedApp, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/FIX-UPDATE-VERSION/ui");
/** The Rust host's last release, where the public feed still ended. */
const OLDER = "1.0.259";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

/** A loopback feed in the release format whose `stable.json` names `version`. */
async function startFeed(version: string): Promise<{ readonly url: string; readonly asked: Array<string>; readonly close: () => Promise<void> }> {
  const asked: Array<string> = [];
  const server = Http.createServer((request, response) => {
    asked.push(request.url ?? "");
    if (request.url !== "/stable.json") return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ version, artifacts: {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/`, asked, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** The built extension, as version `version` (the computer's, so no version notice speaks). */
function extensionAt(version: string): string {
  const dir = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-ext-"));
  FS.cpSync(extensionDir, dir, { recursive: true });
  const file = Path.join(dir, "manifest.json");
  FS.writeFileSync(file, JSON.stringify({ ...(JSON.parse(FS.readFileSync(file, "utf8")) as Record<string, unknown>), version }, null, 2));
  return dir;
}

/** One T3 call from the app page over its own link socket (as update.spec.ts). */
async function t3Call<T>(page: Page, tag: string, payload: unknown): Promise<T> {
  return page.evaluate(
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

interface Opened {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly log: Array<string>;
  readonly close: () => Promise<void>;
}

/** A fresh profile with the extension from `dir`, paired with `host`, with a Project so the sidebar shows. */
async function pairedApp(host: TsHost, dir: string, project: string): Promise<Opened> {
  const profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-current-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    // extensionArgs keeps port 3777 off this computer's own Cupola. The pairing page asks it first
    // and would pair this throwaway profile with that host (FIX-UPDATE-VERSION, 2026-11-20).
    args: extensionArgs(dir),
  });
  const page = await context.newPage();
  const log: Array<string> = [];
  page.on("console", (message) => log.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveTitle("Cupola");
  await t3Call(page, "projects.createNew", { name: project });
  await page.reload();
  await expect(page.getByText(project).first()).toBeVisible({ timeout: 30_000 });
  return {
    context,
    page,
    log,
    close: async () => {
      await context.close();
      FS.rmSync(profile, { recursive: true, force: true });
    },
  };
}

test.beforeAll(() => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
});

test("a computer newer than the feed's release is offered nothing and shows its own version", async () => {
  const feed = await startFeed(OLDER);
  const host = await startTsHost({
    env: { CUPOLA_UPDATE_URL: feed.url, ...(packagedApp() === undefined ? { CUPOLA_SOURCE_RELEASE_VERSION: "2.0.6" } : {}) },
  });
  let app: Opened | undefined;
  let dir: string | undefined;
  try {
    const entry = await host.api<Record<string, unknown>>("GET", "/api/v1/host/update");
    const version = String(entry["version"]);
    // Cupola's own release version (the build's WONDER_BUILD_VERSION), not T3's and not a placeholder.
    expect(version).toMatch(/^[1-9]\d*\.\d+\.\d+$/);
    if (packagedApp() === undefined) expect(version).toBe("2.0.6");
    // A release can install an update itself (Install update); none is offered, none has run.
    expect(entry).toEqual({ version, latestVersion: OLDER, available: false, command: "cupola update", notes: null, canInstall: true, progress: null });
    const status = host.cli(["--json", "status"]);
    expect(JSON.parse(status.stdout) as { version?: unknown }).toMatchObject({ version });

    dir = extensionAt(version);
    app = await pairedApp(host, dir, "current-project");
    const { page } = app;
    // About first: once it shows the computer's answer, the sidebar has read the same one.
    await page.goto(`${origin}/index.html#/settings/about`);
    const about = page.getByTestId("cupola-update-status");
    await expect(about).toHaveAttribute("data-state", "current", { timeout: 30_000 });
    await expect(about).toHaveText(`Cupola ${version} is up to date.`);
    await expect(page.getByText(`Version ${version}`, { exact: true })).toBeVisible();
    await expect(page.getByTestId("cupola-update-command")).toHaveCount(0);
    await expect(page.getByTestId("cupola-skew-notice")).toHaveCount(0);
    await expect(page.getByText(OLDER)).toHaveCount(0);
    await page.getByText("Updates", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: Path.join(evidenceDir, packagedApp() === undefined ? "current-about.png" : "packaged-current-about.png") });

    await page.goto(`${origin}/index.html`);
    await expect(page.getByText("current-project").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="composer-editor"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("cupola-update-pill")).toHaveCount(0);
    await expect(page.getByTestId("cupola-skew-banner")).toHaveCount(0);
    await expect(page.getByText(/is available/)).toHaveCount(0);
    await page.screenshot({ path: Path.join(evidenceDir, packagedApp() === undefined ? "current-sidebar.png" : "packaged-current-sidebar.png") });
    expect(feed.asked).toEqual(["/stable.json"]);
  } catch (error) {
    console.log(`page console:\n${app?.log.join("\n")}\nhost output (tail):\n${host.output().slice(-4000)}`);
    await app?.page.screenshot({ path: Path.join(evidenceDir, "failure-current.png") }).catch(() => {});
    throw error;
  } finally {
    await app?.close();
    if (dir !== undefined) FS.rmSync(dir, { recursive: true, force: true });
    await host.stop();
    await feed.close();
  }
});

test("a computer running Cupola from source is a development build: no offer, no version notice", async () => {
  test.skip(packagedApp() !== undefined, "a packaged app is a release");
  const feed = await startFeed(OLDER);
  const host = await startTsHost({ env: { CUPOLA_UPDATE_URL: feed.url } });
  let app: Opened | undefined;
  try {
    const entry = await host.api<Record<string, unknown>>("GET", "/api/v1/host/update");
    expect(entry).toMatchObject({ latestVersion: null, available: false, development: true });

    app = await pairedApp(host, extensionDir, "development-project");
    const { page } = app;
    await page.goto(`${origin}/index.html#/settings/about`);
    const about = page.getByTestId("cupola-update-status");
    await expect(about).toHaveAttribute("data-state", "development", { timeout: 30_000 });
    await expect(about).toContainText("from its source code, not a release");
    await expect(page.getByText("Development build", { exact: true })).toBeVisible();
    await expect(page.getByTestId("cupola-update-command")).toHaveCount(0);
    await expect(page.getByTestId("cupola-skew-notice")).toHaveCount(0);
    await page.getByText("Updates", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: Path.join(evidenceDir, "development-about.png") });

    await page.goto(`${origin}/index.html`);
    await expect(page.getByText("development-project").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="composer-editor"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("cupola-update-pill")).toHaveCount(0);
    await expect(page.getByTestId("cupola-skew-banner")).toHaveCount(0);
    // A source checkout reads no feed at all.
    expect(feed.asked).toEqual([]);
  } catch (error) {
    console.log(`page console:\n${app?.log.join("\n")}\nhost output (tail):\n${host.output().slice(-4000)}`);
    await app?.page.screenshot({ path: Path.join(evidenceDir, "failure-development.png") }).catch(() => {});
    throw error;
  } finally {
    await app?.close();
    await host.stop();
    await feed.close();
  }
});
