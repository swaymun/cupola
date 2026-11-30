/**
 * Cupola's own extension updates (worker/updated.ts, pages/updated/) and version skew between
 * Cupola in Chrome and Cupola on the computer (app/versionSkew.tsx).
 *
 * - Updates: a copy of the built extension is installed at an older version, then its files become
 *   the built version and Chrome loads it again, as it applies an update.
 *   First install opens no tab, the update opens exactly one "Cupola updated" tab, and a reload at
 *   the same version opens none.
 * - Skew: a throwaway Cupola host (tsHost.ts) at a release version (2.0.9), and a copy of the
 *   extension that is a release build that says it is newer, then older. The newer extension shows
 *   "Update Cupola on your computer" with the way to Cupola's updater (Settings → About and its
 *   command). The older one, loaded unpacked as every test's is, says Chrome cannot update it and
 *   where to update it, with no "Restart to update"; installed by Chrome (its installType reported as
 *   "normal" to the page) it asks Chrome for its update and offers "Restart to update", which
 *   restarts the extension. The development build (no WONDER_BUILD_VERSION, as check.sh builds it)
 *   shows no notice and says what it is in Settings → About (owner's capture of 2026-11-23: "This
 *   computer runs Cupola 2.0.9 and Chrome has Cupola 0.1.0 ... Restart to update").
 *
 * Captures go to .local/evidence/EXT-UPDATE-PAGE/ui/ (the development build's and the unpacked
 * extension's also to .local/evidence/W18-CHROME-DEV-SKEW/ui/).
 */
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { DEVELOPMENT_VERSION_NAME } from "../../extension/src/app/developmentBuild.ts";
import { EXTENSION_ID, NO_LIVE_HOST, extensionArgs, extensionDir } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-UPDATE-PAGE/ui");
const devSkewEvidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-DEV-SKEW/ui");
const builtVersion = (): string => (JSON.parse(FS.readFileSync(Path.join(extensionDir, "manifest.json"), "utf8")) as { version: string }).version;

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

/** A copy of the built extension that says it is the release build of `version`, in a folder of its own. */
function extensionCopy(version: string): string {
  const dir = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-ext-"));
  FS.cpSync(extensionDir, dir, { recursive: true });
  setVersion(dir, version);
  return dir;
}

function setVersion(dir: string, version: string): void {
  const file = Path.join(dir, "manifest.json");
  // A release build carries its version and no development marker (build/build.ts).
  const { version_name: _development, ...manifest } = JSON.parse(FS.readFileSync(file, "utf8")) as Record<string, unknown>;
  FS.writeFileSync(file, JSON.stringify({ ...manifest, version }, null, 2));
}

/** A copy of the built extension as check.sh builds it: the development build, unchanged. */
function developmentCopy(): string {
  const manifest = JSON.parse(FS.readFileSync(Path.join(extensionDir, "manifest.json"), "utf8")) as Record<string, unknown>;
  if (manifest["version_name"] !== DEVELOPMENT_VERSION_NAME) {
    throw new Error(`${extensionDir} is not a development build (version_name ${String(manifest["version_name"])}); build it without WONDER_BUILD_VERSION.`);
  }
  const dir = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-ext-"));
  FS.cpSync(extensionDir, dir, { recursive: true });
  return dir;
}

async function launch(profile: string, dir: string, installedByChrome = false): Promise<{ context: BrowserContext; worker: Worker }> {
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: extensionArgs(dir),
  });
  // A test can only load the extension unpacked; Chrome reports one it installed from the Store as "normal".
  if (installedByChrome) {
    await context.addInitScript(() => {
      const getSelf = chrome.management.getSelf.bind(chrome.management);
      chrome.management.getSelf = (async () => ({ ...(await getSelf()), installType: "normal" })) as typeof chrome.management.getSelf;
    });
  }
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  return { context, worker };
}

interface LastInstall {
  readonly reason: string;
  readonly previousVersion: string | null;
  readonly version: string;
  readonly opened: boolean;
}

/** Waits until the worker has handled the install event `expected` describes (worker/updated.ts's record). */
async function expectInstall(worker: Worker, expected: LastInstall): Promise<void> {
  await expect
    .poll(() => worker.evaluate(async () => (await chrome.storage.session.get("lastInstall"))["lastInstall"] ?? null), { timeout: 20_000 })
    .toEqual(expected);
}

const updatedTabs = (context: BrowserContext) => context.pages().filter((open) => open.url().startsWith(`${origin}/updated.html`));

test.beforeAll(() => {
  FS.mkdirSync(evidenceDir, { recursive: true });
  FS.mkdirSync(devSkewEvidenceDir, { recursive: true });
});

/**
 * A browser with no extension, where the test installs the unpacked extension the way Load unpacked
 * does (CDP `Extensions.loadUnpacked`). Installing the same folder again is Chrome's reload: with
 * changed files, the update Chrome applies. (`--load-extension` cannot show an update: Chrome
 * installs such an extension afresh at every launch, and `chrome.runtime.reload()` unloads it.)
 */
async function launchForUpdates(profile: string) {
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: ["--enable-unsafe-extension-debugging", NO_LIVE_HOST],
    ignoreDefaultArgs: ["--disable-extensions"],
  });
  const session = await context.browser()!.newBrowserCDPSession();
  const install = async (dir: string): Promise<void> => {
    const { id } = (await session.send("Extensions.loadUnpacked" as never, { path: dir } as never)) as { id: string };
    expect(id).toBe(EXTENSION_ID);
  };
  return { context, install };
}

/** The extension's worker at `version`, once Chrome has started it. */
async function workerAt(context: BrowserContext, version: string): Promise<Worker> {
  let found: Worker | undefined;
  await expect
    .poll(
      async () => {
        for (const worker of context.serviceWorkers().filter((each) => each.url().startsWith(origin))) {
          const running = await worker.evaluate(() => chrome.runtime.getManifest().version).catch(() => null);
          if (running === version) found = worker;
        }
        return found !== undefined;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return found!;
}

test.describe("the Cupola updated tab", () => {
  let profile: string;
  let dir: string;
  let browser: Awaited<ReturnType<typeof launchForUpdates>> | undefined;

  test.beforeAll(async () => {
    profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-updated-"));
    dir = extensionCopy("0.0.1");
    browser = await launchForUpdates(profile);
  });

  test.afterAll(async () => {
    await browser?.context.close();
    FS.rmSync(profile, { recursive: true, force: true });
    FS.rmSync(dir, { recursive: true, force: true });
  });

  test("first install opens no tab", async () => {
    await browser!.install(dir);
    await expectInstall(await workerAt(browser!.context, "0.0.1"), { reason: "install", previousVersion: null, version: "0.0.1", opened: false });
    expect(updatedTabs(browser!.context)).toHaveLength(0);
  });

  test("an update opens one tab: the new version, what changed and a way into Settings", async () => {
    // Chrome updates an extension by replacing its files and loading it again.
    const { context } = browser!;
    const version = builtVersion();
    setVersion(dir, version);
    await browser!.install(dir);
    await expectInstall(await workerAt(context, version), { reason: "update", previousVersion: "0.0.1", version, opened: true });
    expect(updatedTabs(context)).toHaveLength(1);
    const page = updatedTabs(context)[0]!;
    await page.bringToFront();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Cupola updated to ${version}`);
    await expect(page.getByText("Updated from 0.0.1")).toBeVisible();
    await expect(page.getByRole("heading", { name: "What changed" })).toBeVisible();
    const notes = JSON.parse(FS.readFileSync(Path.resolve(import.meta.dirname, "../../extension/src/pages/updated/notes.json"), "utf8")) as Record<string, Array<string>>;
    expect(notes[version]?.length ?? 0).toBeGreaterThan(0);
    await expect(page.getByTestId("updated-notes").locator("li")).toHaveText(notes[version]!);
    await expect(page.getByRole("button", { name: "Open Cupola Settings" })).toBeVisible();
    await page.screenshot({ path: Path.join(evidenceDir, "updated-page.png") });
    // The theme is painted when the page loads (boot-theme.js), so dark mode needs a reload.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await page.screenshot({ path: Path.join(evidenceDir, "updated-page-dark.png") });
    await page.emulateMedia({ colorScheme: null });
  });

  test("a reload at the same version opens no tab", async () => {
    const { context } = browser!;
    const version = builtVersion();
    for (const open of updatedTabs(context)) await open.close();
    await browser!.install(dir);
    await expectInstall(await workerAt(context, version), { reason: "update", previousVersion: version, version, opened: false });
    expect(updatedTabs(context)).toHaveLength(0);
  });
});

test.describe("version skew between Cupola in Chrome and Cupola on the computer", () => {
  let host: TsHost;
  let hostVersion: string;

  test.beforeAll(async () => {
    test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
    // The release feed is a loopback port nothing listens on: the host reads no outside feed and
    // reports no newer release, so only the version skew speaks.
    // Started as a release: a host from source has no release version to compare with Chrome's.
    host = await startTsHost({ env: { CUPOLA_UPDATE_URL: `http://127.0.0.1:${await closedPort()}/`, CUPOLA_SOURCE_RELEASE_VERSION: "2.0.9" } });
    hostVersion = (await host.api<{ version: string }>("GET", "/api/v1/host/update")).version;
    expect(hostVersion).toBe("2.0.9");
  });

  test.afterAll(async () => {
    await host?.stop();
  });

  /** A profile with the extension at `version`, paired with the host, with a Project open in the app. */
  async function pairedApp(version: string | "development", project: string, installedByChrome = false) {
    const profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-skew-"));
    const dir = version === "development" ? developmentCopy() : extensionCopy(version);
    const { context, worker } = await launch(profile, dir, installedByChrome);
    const page = await context.newPage();
    const pageLog: Array<string> = [];
    page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
    await page.goto(`${origin}/index.html`);
    await expect(page).toHaveURL(`${origin}/pair.html`);
    await pairWithCommand(page, host);
    await page.goto(`${origin}/index.html`);
    await expect(page).toHaveTitle("Cupola");
    await t3Call(page, "projects.createNew", { name: project });
    await page.reload();
    await expect(page.getByText(project).first()).toBeVisible({ timeout: 30_000 });
    const close = async () => {
      await context.close();
      FS.rmSync(profile, { recursive: true, force: true });
      FS.rmSync(dir, { recursive: true, force: true });
    };
    return { context, worker, page, pageLog, close };
  }

  test("Chrome's Cupola newer than the computer's: Update Cupola on your computer, and the updater's command", async () => {
    const [major, minor] = hostVersion.split(".").map(Number);
    const newer = `${major}.${minor! + 1}.0`;
    const app = await pairedApp(newer, "skew-host-older");
    try {
      // The app opens a draft chat in the Project; the composer's notices say which Cupola to update.
      const banner = app.page.getByTestId("cupola-skew-banner");
      await expect(banner).toHaveAttribute("data-kind", "computer-older", { timeout: 30_000 });
      await expect(banner).toHaveText("Update Cupola on your computer");
      await expect(app.page.getByText(`This computer runs Cupola ${hostVersion} and Chrome has Cupola ${newer}.`)).toBeVisible();
      await expect(app.page.getByTestId("cupola-skew-restart")).toHaveCount(0);
      await app.page.screenshot({ path: Path.join(evidenceDir, "skew-computer-older.png") });

      // Open updater: Settings → About, with the command to run on the computer.
      await app.page.getByTestId("cupola-skew-updater").click();
      await expect(app.page).toHaveURL(`${origin}/index.html#/settings/about`);
      const notice = app.page.getByTestId("cupola-skew-notice");
      await expect(notice).toHaveAttribute("data-kind", "computer-older", { timeout: 30_000 });
      await expect(notice).toContainText("Update Cupola on your computer");
      await expect(notice.getByTestId("cupola-update-command")).toHaveText("cupola update");
      await expect(app.page.getByTestId("cupola-update-command")).toHaveCount(1);
      await notice.scrollIntoViewIfNeeded();
      await app.page.screenshot({ path: Path.join(evidenceDir, "skew-computer-older-settings.png") });

      // The "Cupola updated" page's button leads to the same Settings page.
      await app.page.goto(`${origin}/updated.html`);
      await app.page.getByRole("button", { name: "Open Cupola Settings" }).click();
      await expect(app.page).toHaveURL(`${origin}/index.html#/settings/about`);
      await expect(app.page.getByTestId("cupola-skew-notice")).toBeVisible({ timeout: 30_000 });

      // Dismissed, the composer's notice stays away for these two versions.
      await app.page.goto(`${origin}/index.html`);
      await expect(app.page.getByTestId("cupola-skew-banner")).toBeVisible({ timeout: 30_000 });
      await app.page.getByRole("button", { name: "Dismiss version notice" }).click();
      await expect(app.page.getByTestId("cupola-skew-banner")).toHaveCount(0);
      await app.page.reload();
      await expect(app.page.getByText("skew-host-older").first()).toBeVisible({ timeout: 30_000 });
      await expect(app.page.locator('[data-testid="composer-editor"]')).toBeVisible({ timeout: 30_000 });
      await expect(app.page.getByTestId("cupola-skew-banner")).toHaveCount(0);
    } catch (error) {
      console.log(`page console:\n${app.pageLog.join("\n")}\nhost output (tail):\n${host.output().slice(-4000)}`);
      await app.page.screenshot({ path: Path.join(evidenceDir, "failure-computer-older.png") }).catch(() => {});
      throw error;
    } finally {
      await app.close();
    }
  });

  test("a development build of Cupola for Chrome: no version notice, and About says it is a development build", async () => {
    const app = await pairedApp("development", "skew-development");
    try {
      // The composer is up and the computer's version is read (About), yet no notice speaks.
      await expect(app.page.locator('[data-testid="composer-editor"]')).toBeVisible({ timeout: 30_000 });
      await app.page.goto(`${origin}/index.html#/settings/about`);
      await expect(app.page.getByTestId("cupola-update-status")).toHaveAttribute("data-state", "current", { timeout: 30_000 });
      await expect(app.page.getByText(`Version ${hostVersion}`, { exact: true })).toBeVisible();
      await expect(app.page.getByTestId("cupola-version-label")).toHaveText("Development build of Cupola for Chrome");
      await expect(app.page.getByTestId("cupola-version")).toHaveText(builtVersion());
      await expect(app.page.getByTestId("cupola-skew-notice")).toHaveCount(0);
      await expect(app.page.getByTestId("cupola-skew-restart")).toHaveCount(0);
      await app.page.screenshot({ path: Path.join(devSkewEvidenceDir, "dev-build-settings-about.png") });
      await app.page.goto(`${origin}/index.html`);
      await expect(app.page.getByText("skew-development").first()).toBeVisible({ timeout: 30_000 });
      await expect(app.page.locator('[data-testid="composer-editor"]')).toBeVisible({ timeout: 30_000 });
      await expect(app.page.getByTestId("cupola-skew-banner")).toHaveCount(0);
      await expect(app.page.getByText("Update Cupola")).toHaveCount(0);
      await app.page.screenshot({ path: Path.join(devSkewEvidenceDir, "dev-build-chat-no-notice.png") });
    } catch (error) {
      console.log(`page console:\n${app.pageLog.join("\n")}\nhost output (tail):\n${host.output().slice(-4000)}`);
      await app.page.screenshot({ path: Path.join(evidenceDir, "failure-development.png") }).catch(() => {});
      throw error;
    } finally {
      await app.close();
    }
  });

  test("Chrome's Cupola older than the computer's, loaded unpacked: where to update it, and no Restart to update", async () => {
    const older = "2.0.8";
    const app = await pairedApp(older, "skew-chrome-unpacked");
    try {
      const banner = app.page.getByTestId("cupola-skew-banner");
      await expect(banner).toHaveAttribute("data-kind", "chrome-older", { timeout: 30_000 });
      await expect(banner).toHaveText("Update Cupola in Chrome");
      await expect(
        app.page.getByText(
          `This computer runs Cupola ${hostVersion} and Chrome has Cupola ${older}. Chrome cannot update a Cupola for Chrome loaded from a folder.`,
          { exact: false },
        ),
      ).toBeVisible({ timeout: 30_000 });
      await expect(app.page.getByTestId("cupola-skew-restart")).toHaveCount(0);
      await expect(app.page.getByTestId("cupola-skew-updater")).toHaveCount(0);
      await app.page.screenshot({ path: Path.join(devSkewEvidenceDir, "unpacked-older-chat.png") });

      await app.page.goto(`${origin}/index.html#/settings/about`);
      const notice = app.page.getByTestId("cupola-skew-notice");
      await expect(notice).toHaveAttribute("data-kind", "chrome-older", { timeout: 30_000 });
      await expect(notice).toContainText("chrome://extensions");
      await expect(app.page.getByTestId("cupola-version-label")).toHaveText("Version");
      await expect(app.page.getByRole("button", { name: "Restart to update" })).toHaveCount(0);
      await notice.scrollIntoViewIfNeeded();
      await app.page.screenshot({ path: Path.join(devSkewEvidenceDir, "unpacked-older-settings.png") });
    } catch (error) {
      console.log(`page console:\n${app.pageLog.join("\n")}\nhost output (tail):\n${host.output().slice(-4000)}`);
      await app.page.screenshot({ path: Path.join(evidenceDir, "failure-chrome-unpacked.png") }).catch(() => {});
      throw error;
    } finally {
      await app.close();
    }
  });

  test("Chrome's Cupola older than the computer's, installed by Chrome: Chrome is asked for its update, and Restart to update restarts it", async () => {
    const older = "2.0.8";
    const app = await pairedApp(older, "skew-chrome-older", true);
    try {
      const banner = app.page.getByTestId("cupola-skew-banner");
      await expect(banner).toHaveAttribute("data-kind", "chrome-older", { timeout: 30_000 });
      await expect(banner).toHaveText("Update Cupola in Chrome");
      // This extension has no update address: Chrome answers that it has nothing newer.
      await expect(
        app.page.getByText(
          `This computer runs Cupola ${hostVersion} and Chrome has Cupola ${older}. Chrome has not downloaded the newer Cupola yet.`,
          { exact: false },
        ),
      ).toBeVisible({ timeout: 30_000 });
      await expect(app.page.getByTestId("cupola-skew-updater")).toHaveCount(0);
      await expect(app.page.getByTestId("cupola-skew-restart")).toBeVisible();
      await app.page.screenshot({ path: Path.join(evidenceDir, "skew-chrome-older.png") });
      await app.page.screenshot({ path: Path.join(devSkewEvidenceDir, "release-2.0.8-chat.png") });

      await app.page.goto(`${origin}/index.html#/settings/about`);
      const notice = app.page.getByTestId("cupola-skew-notice");
      await expect(notice).toHaveAttribute("data-kind", "chrome-older", { timeout: 30_000 });
      await expect(notice.getByRole("button", { name: "Restart to update" })).toBeVisible();
      await notice.scrollIntoViewIfNeeded();
      await app.page.screenshot({ path: Path.join(evidenceDir, "skew-chrome-older-settings.png") });

      // Restart to update restarts the extension (chrome.runtime.reload), which closes its pages.
      // What the restarted extension does at the same version is the reload test above.
      // The click's own wait sees its page go away; that is the restart, any other error is not.
      const closed = app.page.waitForEvent("close", { timeout: 30_000 });
      const click = notice
        .getByRole("button", { name: "Restart to update" })
        .click()
        .catch((error: unknown) => {
          if (!String(error).includes("has been closed")) throw error;
        });
      await Promise.all([closed, click]);
    } catch (error) {
      console.log(`page console:\n${app.pageLog.join("\n")}\nhost output (tail):\n${host.output().slice(-4000)}`);
      await app.page.screenshot({ path: Path.join(evidenceDir, "failure-chrome-older.png") }).catch(() => {});
      throw error;
    } finally {
      await app.close();
    }
  });
});

/** A loopback port that was free a moment ago: connections to it are refused. */
async function closedPort(): Promise<number> {
  const server = Net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as Net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** One T3 call from the app page over its own link socket (as update.spec.ts does). */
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
