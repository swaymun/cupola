/**
 * Settings → Connections → Screen sharing (W18-UI-PERMISSIONS), the real extension in a throwaway
 * profile against throwaway Cupola hosts (tsHost.ts: own home, data folder, host key and port):
 *
 * 1. A host on this Linux computer: the section says Screen Recording and Accessibility do not apply,
 *    and `cupola permissions status --json` against the same host says the same (`not_macos`).
 * 2. A host from source with the Mac seam (`CUPOLA_TEST_MAC_PERMISSIONS=1`, computer-screens
 *    screens.ts `macPermissionsApply`): it answers as a Mac from the computer helper that
 *    `WONDER_COMPUTER_USE_BIN` names, here a script answering `--permissions` from a file the test
 *    writes (the helper's test seam). Screen Recording starts allowed and Accessibility not; the test
 *    then "grants" Accessibility by rewriting that file (simulated: no Mac, no System Settings) and
 *    focuses the page, which asks again without a reload. Open System Settings goes to the host,
 *    whose seam opener writes the pane's address to a file instead of opening anything.
 *
 * Captures and the answers compared go to .local/evidence/W18-UI-PERMISSIONS/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { expect, test, type Page } from "@playwright/test";

import { EXTENSION_ID, launchWithExtension, type LoadedExtension } from "./extension.ts";
import { readCommand, runCommand, showCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-UI-PERMISSIONS/ui");
const SCREEN_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const ACCESSIBILITY_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

test.setTimeout(240_000);

let host: TsHost | undefined;
let loaded: LoadedExtension | undefined;
let scratch: string | undefined;

test.afterEach(async () => {
  await loaded?.close();
  await host?.stop();
  if (scratch !== undefined) FS.rmSync(scratch, { recursive: true, force: true });
  loaded = undefined;
  host = undefined;
  scratch = undefined;
});

async function pairAndOpenConnections(page: Page, paired: TsHost): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${origin}/pair.html`);
  await showCommand(page, paired);
  const { command } = await readCommand(page);
  const run = runCommand(paired, command);
  expect(run.status, run.stderr).toBe(0);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await page.goto(`${origin}/index.html#/settings/connections`);
  await expect(page.locator("section#screen-sharing")).toBeVisible({ timeout: 30_000 });
}

/** The worker's answer to the section's question: what the host's route said, as the section reads it. */
const workerAnswer = (page: Page, message: unknown): Promise<unknown> =>
  page.evaluate((sent) => chrome.runtime.sendMessage(sent), message);

const capture = async (page: Page, name: string): Promise<void> => {
  const section = page.locator("section#screen-sharing");
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: Path.join(evidenceDir, `${name}.png`) });
  await page.screenshot({ path: Path.join(evidenceDir, `${name}-page.png`), fullPage: true });
};

test("Screen sharing on a computer that is not a Mac says the permissions do not apply, as the CLI does", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost({ hostName: "Linux computer" });
  loaded = await launchWithExtension();
  const page = await loaded.context.newPage();
  await pairAndOpenConnections(page, host);

  const section = page.getByTestId("screen-sharing");
  await expect(section).toHaveAttribute("data-state", "not-mac", { timeout: 30_000 });
  await expect(page.getByTestId("screen-sharing-status")).toContainText("They don't apply to this computer");
  await expect(page.locator("section#screen-sharing").locator("button")).toHaveCount(0);
  await capture(page, "linux-not-a-mac");

  const route = await workerAnswer(page, { t: "cupola.computer.permissions" });
  const cli = host.cli(["--json", "permissions", "status"]);
  FS.writeFileSync(
    Path.join(evidenceDir, "linux-compare.log"),
    [`route (via the worker): ${JSON.stringify(route)}`, `cupola permissions status --json: exit ${cli.status} ${cli.stdout.trim()}${cli.stderr.trim()}`, ""].join("\n"),
  );
  expect(route).toEqual({ ok: true, applies: false });
  expect(cli.status).toBe(1);
  expect(`${cli.stdout}${cli.stderr}`).toContain("not_macos");
});

test("Screen sharing on a Mac: each permission's state for the program macOS answers for, Open System Settings, and a re-check on focus", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-permissions-seam-"));
  const grants = Path.join(scratch, "grants.json");
  const opened = Path.join(scratch, "opened");
  const calls = Path.join(scratch, "calls");
  const helper = Path.join(scratch, "helper");
  FS.writeFileSync(grants, JSON.stringify({ screenRecording: true, accessibility: false }));
  FS.writeFileSync(helper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n[ "$1" = --permissions ] || exit 2\ncat '${grants}'\n`, { mode: 0o755 });
  host = await startTsHost({
    hostName: "Mac seam computer",
    env: { CUPOLA_TEST_MAC_PERMISSIONS: "1", CUPOLA_TEST_MAC_PERMISSIONS_OPENED: opened, WONDER_COMPUTER_USE_BIN: helper },
  });
  loaded = await launchWithExtension();
  const page = await loaded.context.newPage();
  await pairAndOpenConnections(page, host);
  const log: Array<string> = [];

  // Before: Screen Recording allowed, Accessibility not.
  const section = page.getByTestId("screen-sharing");
  await expect(section).toHaveAttribute("data-state", "mac", { timeout: 30_000 });
  await expect(page.getByTestId("screen-sharing-screenRecording")).toHaveAttribute("data-state", "granted");
  await expect(page.getByTestId("screen-sharing-accessibility")).toHaveAttribute("data-state", "missing");
  await expect(page.getByTestId("screen-sharing-accessibility")).toContainText("Not allowed");
  await expect(page.getByTestId("screen-sharing-checked-for")).toContainText("Checked for the program Cupola was started from");
  await capture(page, "mac-before-accessibility-missing");
  log.push(`before: route (via the worker): ${JSON.stringify(await workerAnswer(page, { t: "cupola.computer.permissions" }))}`);

  // Open System Settings for Accessibility: the host's opener gets that pane's address, and only it.
  await page.getByTestId("screen-sharing-open-accessibility").click();
  await expect(page.locator("section#screen-sharing").getByText("Opened on the computer.")).toBeVisible({ timeout: 30_000 });
  expect(FS.readFileSync(opened, "utf8")).toBe(`${ACCESSIBILITY_PANE}\n`);
  log.push(`open accessibility: the host's opener got ${JSON.stringify(FS.readFileSync(opened, "utf8").trim())}`);
  await capture(page, "mac-opened-accessibility");

  // Simulated grant (the helper's test seam): Accessibility on. Focus brings the page back; no reload.
  FS.writeFileSync(grants, JSON.stringify({ screenRecording: true, accessibility: true }));
  const before = FS.readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("screen-sharing-accessibility")).toHaveAttribute("data-state", "granted", { timeout: 30_000 });
  await expect(page.getByTestId("screen-sharing-accessibility")).toContainText("Allowed");
  expect(FS.readFileSync(calls, "utf8").split("\n").filter(Boolean).length).toBeGreaterThan(before);
  await capture(page, "mac-after-accessibility-granted");
  log.push(`after grant + focus: route (via the worker): ${JSON.stringify(await workerAnswer(page, { t: "cupola.computer.permissions" }))}`);

  // A helper that cannot say: both unknown, with the reason in words, and the buttons still there.
  FS.writeFileSync(grants, "not json");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("screen-sharing-screenRecording")).toHaveAttribute("data-state", "unknown", { timeout: 30_000 });
  await expect(page.getByTestId("screen-sharing-screenRecording")).toContainText("Cupola couldn't check it: Cupola's computer helper gave no answer");
  await capture(page, "mac-unknown");
  await page.getByTestId("screen-sharing-open-screenRecording").click();
  await expect(page.getByTestId("screen-sharing-open-screenRecording-failed")).toContainText("Cupola's computer helper gave no answer", { timeout: 30_000 });
  await capture(page, "mac-open-failed");
  expect(FS.readFileSync(opened, "utf8")).toBe(`${ACCESSIBILITY_PANE}\n`);
  expect(FS.readFileSync(opened, "utf8")).not.toContain(SCREEN_PANE);
  log.push(`helper calls: ${FS.readFileSync(calls, "utf8").trim().split("\n").join(" | ")}`);
  FS.writeFileSync(Path.join(evidenceDir, "mac-seam.log"), `${log.join("\n")}\n`);
});
