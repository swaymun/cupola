/**
 * First run with nothing paired (pages/pair/FirstRun.tsx): the pairing page first asks whether
 * Cupola Host answers on this computer. No host: what it is and how to get it, and "Check again"
 * moves on once one answers. An old host (the claim answers 403 "origin rejected"): how to update
 * it. A current host: the pairing steps; this stand-in has no one-step connect (`POST
 * /api/v1/pairing/local` is 404, as on an older Cupola), so they are the pasted link's. Hosts are
 * fixtureHost.ts stand-ins; the real host's one command is pair-command.spec.ts and t3-host.spec.ts.
 *
 * The stand-in for the default port listens on a free port that this test's browser reaches as
 * 127.0.0.1:3777 (extension.ts `noLiveHost`), so the test runs beside a real Cupola and never asks it.
 *
 * The install and update steps follow this computer's platform (`chrome.runtime.getPlatformInfo`).
 * Each test pins the platform Chrome reports (`pinPlatform`), so the Mac steps are checked on a
 * Linux box too, and Linux and Windows have their own; their captures go to
 * .local/evidence/W18-CHROME-RELIABILITY/ui/first-run/.
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, launchWithExtension, watchProblems, type LoadedExtension } from "./extension.ts";
import { standInPort, startFixtureHost, type FixtureHost } from "./fixtureHost.ts";

const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const evidence = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-T3-UI/ui/first-run");
const platformEvidence = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RELIABILITY/ui/first-run");

async function capture(page: Page, name: string, folder = evidence): Promise<void> {
  FS.mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: Path.join(folder, name), fullPage: true });
}

/** Makes the extension's pages see `os` as Chrome's platform (`mac`, `linux`, `win`). */
async function pinPlatform(context: BrowserContext, os: "mac" | "linux" | "win"): Promise<void> {
  await context.addInitScript((pinned) => {
    const runtime = (globalThis as { chrome?: { runtime?: { getPlatformInfo?: unknown } } }).chrome?.runtime;
    if (runtime === undefined) return;
    runtime.getPlatformInfo = () => Promise.resolve({ os: pinned, arch: "x86-64", nacl_arch: "x86-64" });
    const platform = pinned === "mac" ? "MacIntel" : pinned === "win" ? "Win32" : "Linux x86_64";
    Object.defineProperty(Navigator.prototype, "platform", { get: () => platform, configurable: true });
  }, os);
}

/** A browser with the extension, its pages seeing `os` as the platform. */
async function launch(os: "mac" | "linux" | "win" = "mac"): Promise<LoadedExtension> {
  const launched = await launchWithExtension(undefined, defaultPort);
  await pinPlatform(launched.context, os);
  return launched;
}

/** The controls a person can use on the page, by accessible name, in order. */
function controls(page: Page): Promise<Array<string>> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("button, a[href], input, summary")]
      .filter((element) => element.checkVisibility())
      .map((element) =>
        (element.getAttribute("aria-label") ?? element.innerText ?? element.getAttribute("data-testid") ?? "").trim() ||
        `input#${element.id}`,
      ),
  );
}

let loaded: LoadedExtension | undefined;
const hosts: Array<FixtureHost> = [];
/** This test's port 3777: where its stand-in for the default port listens. */
let defaultPort = 0;

/** A stand-in host: on the browser's default port, or on `port` (0 for any free one). */
async function host(claim: "current" | "old", port?: number): Promise<FixtureHost> {
  const started = await startFixtureHost(
    port === undefined ? { claim, port: defaultPort, standIn: true } : { claim, port },
  );
  hosts.push(started);
  return started;
}

test.beforeEach(async () => {
  defaultPort = await standInPort();
});

test.afterEach(async () => {
  await loaded?.close();
  loaded = undefined;
  for (const each of hosts.splice(0)) await each.close();
});

test("no host: the page says Cupola needs Cupola Host and how to get it; Check again moves on once one answers", async () => {
  loaded = await launch();
  const page = await loaded.context.newPage();
  await page.goto(`${ORIGIN}/pair.html`);

  const noHost = page.getByTestId("first-run-no-host");
  await expect(noHost).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cupola needs Cupola Host on this computer" })).toBeVisible();
  await expect(noHost).toContainText("Nothing answered at 127.0.0.1:3777.");
  // Exactly the install steps README.md gives, and the release address INSTALL.md gives.
  await expect(page.getByTestId("first-run-install")).toHaveText(
    "brew install --cask swaymun/tap/cupola\ncupola setup --autostart",
  );
  await expect(noHost).toContainText("curl -fsSL https://getcupola.app/install.sh | sh");
  await expect(page.getByRole("link", { name: "the latest release" })).toHaveAttribute(
    "href",
    "https://github.com/swaymun/cupola/releases/latest",
  );
  // Nothing to paste a link into until a host answers.
  await expect(page.getByTestId("pair-link")).toHaveCount(0);
  expect(await controls(page)).toEqual([
    "the latest release",
    "Cupola uses another port on this computer",
    "Check again",
  ]);
  await capture(page, "first-run-no-host.png");

  // Cupola Host starts; the person asks again.
  const started = await host("current");
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByTestId("pair-link")).toBeVisible();
  await expect(page.getByTestId("first-run-no-host")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  // The check asked only the host on this computer: its health, then the claim with this extension's
  // origin, then (the worker) a code to connect in one step, which this older stand-in does not offer.
  expect(started.requests).toEqual([
    "GET /healthz (no origin)",
    `POST /api/v1/pairing/claim ${ORIGIN}`,
    `POST /api/v1/pairing/local ${ORIGIN}`,
  ]);
});

test("no host on the default port: a port typed there is checked and remembered", async () => {
  const other = await host("current", 0);
  loaded = await launch();
  const page = await loaded.context.newPage();
  await page.goto(`${ORIGIN}/pair.html`);
  await expect(page.getByTestId("first-run-no-host")).toBeVisible();

  await page.getByText("Cupola uses another port on this computer").click();
  await page.getByTestId("pair-port").fill(String(other.port));
  await expect(page.getByTestId("pair-link")).toBeVisible();
  await expect(page.getByTestId("pair-port")).toHaveValue(String(other.port));

  // The chosen port persists: the next visit looks there first and shows the pairing steps.
  await page.reload();
  await expect(page.getByTestId("pair-link")).toBeVisible();
  await expect(page.getByTestId("pair-port")).toHaveValue(String(other.port));
});

test("old host: a host that refuses this extension's origin is asked to update", async () => {
  await host("old");
  loaded = await launch();
  const page = await loaded.context.newPage();
  await page.goto(`${ORIGIN}/pair.html`);

  const oldHost = page.getByTestId("first-run-old-host");
  await expect(oldHost).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cupola Host on this computer needs an update" })).toBeVisible();
  await expect(oldHost).toContainText("does not accept Cupola for Chrome");
  // INSTALL.md's update steps for each way of installing.
  await expect(page.getByTestId("first-run-update")).toHaveText("brew upgrade --cask cupola\ncupola update");
  await expect(oldHost).toContainText("cupola update");
  await expect(page.getByTestId("pair-link")).toHaveCount(0);
  expect(await controls(page)).toEqual(["the latest release", "Check again"]);
  await capture(page, "first-run-old-host.png");

  // Updated: the same port now answers as a current host.
  for (const each of hosts.splice(0)) await each.close();
  await host("current");
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByTestId("pair-link")).toBeVisible();
});

for (const platform of [
  {
    os: "linux",
    name: "Linux",
    install: "curl -fsSL https://getcupola.app/install.sh | sh\ncupola setup --autostart",
    reinstall: "curl -fsSL https://getcupola.app/install.sh | sh",
  },
  {
    os: "win",
    name: "Windows",
    install: "irm https://getcupola.app/install.ps1 | iex\ncupola start",
    reinstall: "irm https://getcupola.app/install.ps1 | iex",
  },
] as const) {
  test(`no host on ${platform.name}: the install steps are ${platform.name}'s, not the Mac's`, async () => {
    loaded = await launch(platform.os);
    const page = await loaded.context.newPage();
    await page.goto(`${ORIGIN}/pair.html`);

    const noHost = page.getByTestId("first-run-no-host");
    await expect(noHost).toHaveAttribute("data-platform", platform.os === "win" ? "windows" : "linux");
    // SETUP.md "Linux" and install.ps1's own last line: install, then init and start.
    await expect(page.getByTestId("first-run-install")).toHaveText(platform.install);
    await expect(noHost).toContainText("experimental");
    await expect(noHost).not.toContainText("brew");
    await expect(noHost).not.toContainText("Mac");
    await expect(page.getByRole("link", { name: "the latest release" })).toHaveAttribute(
      "href",
      "https://github.com/swaymun/cupola/releases/latest",
    );
    await capture(page, `first-run-no-host-${platform.os}.png`, platformEvidence);
  });

  test(`old host on ${platform.name}: cupola update, or the installer again`, async () => {
    await host("old");
    loaded = await launch(platform.os);
    const page = await loaded.context.newPage();
    await page.goto(`${ORIGIN}/pair.html`);

    const oldHost = page.getByTestId("first-run-old-host");
    await expect(oldHost).toBeVisible();
    await expect(page.getByTestId("first-run-update")).toHaveText("cupola update");
    await expect(oldHost).toContainText(platform.reinstall);
    await expect(oldHost).not.toContainText("brew");
    await capture(page, `first-run-old-host-${platform.os}.png`, platformEvidence);
  });
}

test("current host: the pairing steps show, and the check logs nothing", async () => {
  const current = await host("current");
  loaded = await launch();
  const page = await loaded.context.newPage();
  const problems = await watchProblems(page, loaded.worker, { firstRunHost: current.origin });
  await page.goto(`${ORIGIN}/pair.html`);

  await expect(page.getByTestId("pair-link")).toBeFocused();
  await expect(page.getByRole("heading", { name: "Connect Cupola to your computer" })).toBeVisible();
  await expect(page.getByText("On your computer, run cupola pair and paste the link it shows.")).toBeVisible();
  await expect(page.getByTestId("first-run-no-host")).toHaveCount(0);
  await expect(page.getByTestId("first-run-old-host")).toHaveCount(0);
  await capture(page, "first-run-current-host.png");
  expect(problems).toEqual([]);
});
