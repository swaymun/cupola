/**
 * This computer's settings from Settings (W18-UI-HOST-SETTINGS, docs/cupola-settings-map.md), against
 * a throwaway host that `cupola start` runs (tsHost.ts `startSupervisedHost`: its own data folder,
 * port and host key): Same Wi-Fi connections, the relay and the name change from Settings and
 * `cupola status` says so; "Check this computer" shows the login service check with its fix as a
 * button. With `CUPOLA_TEST_AUTOSTART=1` (a box whose systemd user session may get Cupola's unit) the
 * fix button installs the login service and the switch removes it again.
 *
 * Captures and `cupola status` outputs go to .local/evidence/W18-UI-HOST-SETTINGS/ui/<phase>/
 * (`CUPOLA_EVIDENCE_PHASE`, default "after").
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { expect, type Locator, test } from "@playwright/test";

import { EXTENSION_ID, launchWithExtension, type LoadedExtension } from "./extension.ts";
import { readCommand, runCommand, showCommand } from "./pairing.ts";
import { startSupervisedHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const phase = process.env.CUPOLA_EVIDENCE_PHASE ?? "after";
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-UI-HOST-SETTINGS/ui", phase);
const autostart = process.env.CUPOLA_TEST_AUTOSTART === "1";
/** A change restarts the host; `cupola setup` itself waits up to a minute for it. */
const CHANGE_MS = 120_000;

test.setTimeout(600_000);

let host: TsHost | undefined;
let loaded: LoadedExtension | undefined;

test.afterEach(async () => {
  await loaded?.close();
  await host?.stop();
  loaded = undefined;
  host = undefined;
});

test("Settings changes this computer's settings through cupola setup, and Check this computer offers its fix as a button", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  const log: Array<string> = [];
  const note = (line: string) => {
    log.push(line);
    console.log(line);
  };
  host = await startSupervisedHost({ hostName: "Test computer", ...(autostart ? { home: process.env.HOME! } : {}) });
  const running = host;
  const status = (label: string): Record<string, unknown> => {
    const text = running.cli(["status"]);
    note(`$ cupola status   # ${label} (exit ${text.status})\n${text.stdout.trim()}`);
    const json = running.cli(["status", "--json"]);
    return JSON.parse(json.stdout) as Record<string, unknown>;
  };
  status("before any change");

  loaded = await launchWithExtension();
  const page = await loaded.context.newPage();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${origin}/pair.html`);
  await showCommand(page, host);
  const { command } = await readCommand(page);
  const run = runCommand(host, command);
  expect(run.status, run.stderr).toBe(0);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });

  await page.goto(`${origin}/index.html#/settings/connections`);
  const thisComputer = page.locator("section#this-computer");
  await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await expect(page.getByTestId("this-computer-autostart")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("computer-checks")).not.toHaveAttribute("data-state", "loading", { timeout: 60_000 });
  await page.screenshot({ path: Path.join(evidenceDir, "1-connections.png"), fullPage: true });
  await capture(thisComputer, "section-this-computer-before");

  // Check this computer: the login service is not installed, and the fix is a button, not a command.
  const service = page.getByTestId("check-service");
  await expect(service).toHaveAttribute("data-status", "warning");
  await expect(service.getByTestId("check-fix-service")).toHaveText("Start when I sign in");
  await expect(service).not.toContainText("cupola");
  note(`checks: ${await page.getByTestId("computer-checks").innerText()}`.replace(/\s*\n\s*/g, " | "));
  for (const row of await page.locator('[data-testid^="check-"][data-status]').all()) {
    const text = (await row.innerText()).replace(/\s*\n\s*/g, " | ");
    note(`check: ${text}`);
    if ((await row.getByRole("button").count()) > 0) expect(text, "a check with a button names no terminal command").not.toMatch(/`cupola /);
  }
  await capture(page.getByTestId("computer-checks"), "check-panel-header");
  await service.scrollIntoViewIfNeeded();
  await page.screenshot({ path: Path.join(evidenceDir, "2-check-failing-with-fix.png") });

  // Same Wi-Fi connections: on from Settings; the host restarts and `cupola status` says it is on.
  const sameWifi = page.getByTestId("same-wifi");
  await expect(sameWifi).toHaveAttribute("data-checked", "false");
  await page.getByTestId("same-wifi-switch").click();
  await expect(page.getByTestId("same-wifi-saving")).toBeVisible({ timeout: 10_000 });
  await capture(page.locator("section#phones-and-browsers"), "section-phones-and-browsers-saving");
  await expect(sameWifi).toHaveAttribute("data-checked", "true", { timeout: CHANGE_MS });
  await expect(page.getByTestId("same-wifi-saving")).toHaveCount(0, { timeout: CHANGE_MS });
  await expect(page.getByTestId("same-wifi-failure")).toHaveCount(0);
  await capture(page.locator("section#phones-and-browsers"), "section-phones-and-browsers-after");
  expect((status("after Same Wi-Fi connections on in Settings").lan as { enabled: boolean }).enabled).toBe(true);

  // The relay: allowed from Settings, through the route `cupola relay on` uses.
  await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "connected", { timeout: 60_000 });
  const reach = page.locator("section#reach-from-anywhere");
  await expect(page.getByTestId("relay")).toHaveAttribute("data-state", "disallowed", { timeout: 60_000 });
  await capture(reach, "section-reach-from-anywhere-before");
  await page.getByTestId("relay-switch").click();
  await expect(page.getByTestId("relay")).not.toHaveAttribute("data-state", "disallowed", { timeout: 30_000 });
  await expect(page.getByTestId("relay-failure")).toHaveCount(0);
  note(`relay: ${(await page.getByTestId("relay").innerText()).replace(/\s*\n\s*/g, " | ")}`);
  await capture(reach, "section-reach-from-anywhere-after");
  expect((status("after the relay on in Settings").relay as { allowed: boolean }).allowed).toBe(true);

  // The name: saved through `cupola setup --name`.
  await page.getByTestId("this-computer-rename-start").click();
  await page.getByTestId("this-computer-rename-input").fill("Studio computer");
  await page.getByTestId("this-computer-rename-save").click();
  await expect(page.getByTestId("this-computer-name")).toHaveText("Studio computer", { timeout: CHANGE_MS });
  await expect(page.getByTestId("this-computer-rename-failure")).toHaveCount(0);
  expect(status("after renaming in Settings")["host"]).toMatchObject({ hostName: "Studio computer" });

  if (autostart) {
    // The check's fix button installs the login service; the switch shows it and removes it again.
    await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "connected", { timeout: 60_000 });
    await page.getByTestId("computer-checks-run").click();
    await expect(page.getByTestId("check-fix-service")).toBeVisible({ timeout: 60_000 });
    await page.getByTestId("check-fix-service").click();
    await expect(page.getByTestId("this-computer-autostart")).toHaveAttribute("data-checked", "true", { timeout: CHANGE_MS });
    // Passed: the check leaves the list of those needing attention.
    await expect(page.getByTestId("check-service")).toHaveCount(0, { timeout: CHANGE_MS });
    await capture(thisComputer, "section-this-computer-autostart-on");
    expect((status("after Start when I sign in (the check's button)").service as { installed: boolean }).installed).toBe(true);
    await page.getByTestId("this-computer-autostart-switch").click();
    await expect(page.getByTestId("this-computer-autostart")).toHaveAttribute("data-checked", "false", { timeout: CHANGE_MS });
    await expect(page.getByTestId("this-computer-autostart-saving")).toHaveCount(0, { timeout: CHANGE_MS });
    await expect(page.getByTestId("this-computer-autostart-failure")).toHaveCount(0);
    const after = status("after Start Cupola when you sign in off in Settings");
    expect((after.service as { installed: boolean }).installed).toBe(false);
    expect(after.running).toBe(true);
  }

  await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "connected", { timeout: 60_000 });
  await page.screenshot({ path: Path.join(evidenceDir, "3-connections-after.png"), fullPage: true });
  // Screen sharing: this unit's switch beside the permissions rows (W18-UI-PERMISSIONS) on a host with its CLI.
  const sharing = page.locator("section#screen-sharing");
  await expect(page.getByTestId("screen-sharing-computer")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("screen-sharing")).not.toHaveAttribute("data-state", "loading", { timeout: 30_000 });
  await capture(sharing, "section-screen-sharing-after");
  FS.writeFileSync(Path.join(evidenceDir, "host-settings.log"), `${log.join("\n")}\n`);

  async function capture(locator: Locator, name: string): Promise<void> {
    await locator.first().scrollIntoViewIfNeeded();
    await locator.first().screenshot({ path: Path.join(evidenceDir, `${name}.png`) });
  }
});
