/**
 * Connecting this browser in one step (EXT-PAIR-COMMAND), against a throwaway Cupola host
 * (tsHost.ts, no "Allow" alert, as on Linux and Windows): the connect page shows one command,
 * `cupola allow <code>`, with this browser's key fingerprint; a reload replaces the code and the old
 * one stops working; running the shown command with Cupola's real CLI connects the page with no
 * further input, and the CLI names the same fingerprint.
 *
 * Captures and the terminal log go to .local/evidence/EXT-PAIR-COMMAND/ui/.
 *
 * Settings → Connections → This computer (W18-CHROME-THIS-COMPUTER, app/thisComputerSection.tsx;
 * moved out of About by W18-CHROME-CONNECTIONS, app/connectionsSettings.tsx): the sidebar names the
 * page Connections where T3 keeps its connections page, and About no longer shows the section; the
 * paired computer's name, address, port, Cupola version and connection; Forget this computer and
 * Pair again both go through the pairing page and end connected again with the page's command; once
 * the computer stops, the section says why in the new tab's words with Start Cupola. Captures and the
 * log go to .local/evidence/W18-CHROME-CONNECTIONS/ui/.
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { expect, test, type Page } from "@playwright/test";

import { EXTENSION_ID, launchWithExtension, type LoadedExtension } from "./extension.ts";
import { readCommand, runCommand, showCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/EXT-PAIR-COMMAND/ui");
const thisComputerDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-CONNECTIONS/ui");
/** host/connection.ts NOT_RUNNING. */
const NOT_RUNNING = "Cupola isn't running on this computer.";

test.setTimeout(180_000);

let host: TsHost | undefined;
let loaded: LoadedExtension | undefined;

test.afterEach(async () => {
  await loaded?.close();
  await host?.stop();
  loaded = undefined;
  host = undefined;
});

test("the connect page shows one command; running it connects this browser by itself", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  const log: Array<string> = [];
  const note = (line: string) => {
    log.push(line);
    console.log(line);
  };
  host = await startTsHost();
  loaded = await launchWithExtension();
  await loaded.context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await loaded.context.newPage();
  await page.goto(`${origin}/pair.html`);

  const first = await showCommand(page, host);
  note(`page shows: ${first.command}  (key ${first.fingerprint})`);
  // One step: no link to paste and no second code to read anywhere.
  await expect(page.getByTestId("pair-link")).toHaveCount(0);
  await expect(page.getByTestId("pair-verification")).toHaveCount(0);
  await expect(page.getByTestId("pair-approve-command")).toHaveCount(0);
  await page.screenshot({ path: Path.join(evidenceDir, "1-command.png") });

  // Copy puts exactly the command on the clipboard.
  await page.getByTestId("pair-command-copy").click();
  await expect(page.getByTestId("pair-command-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(first.command);

  // A reload asks for a new code; the old one stops working at once.
  await page.reload();
  const second = await readCommand(page);
  note(`after reload: ${second.command}  (key ${second.fingerprint})`);
  expect(second.command).not.toBe(first.command);
  expect(second.fingerprint).toBe(first.fingerprint);
  await page.screenshot({ path: Path.join(evidenceDir, "2-after-reload.png") });
  const stale = runCommand(host, first.command);
  note(`$ ${first.command}\n${stale.stdout}${stale.stderr}(exit ${stale.status})`);
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain("Your browser has a newer code");
  await expect(page.getByTestId("pair-command")).toHaveText(second.command);

  // The owner runs the page's command; nothing else is typed or clicked.
  const run = runCommand(host, second.command);
  note(`$ ${second.command}\n${run.stdout}${run.stderr}(exit ${run.status})`);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain(`key ${second.fingerprint}`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  note(`page: ${(await page.getByTestId("pair-connected").innerText()).trim()}`);
  await page.screenshot({ path: Path.join(evidenceDir, "3-connected.png") });

  // The computer lists this browser once.
  const devices = await host.api<ReadonlyArray<{ kind?: string; label?: string }>>("GET", "/api/v1/devices");
  note(`computer's devices: ${JSON.stringify(devices.map((device) => ({ kind: device.kind, label: device.label })))}`);
  expect(devices.map((device) => device.kind)).toEqual(["browser"]);
  // The same command again is refused: a code works once.
  const reused = runCommand(host, second.command);
  note(`$ ${second.command}\n${reused.stdout}${reused.stderr}(exit ${reused.status})`);
  expect(reused.status).toBe(1);
  FS.writeFileSync(Path.join(evidenceDir, "pair-command.log"), `${log.join("\n")}\n`);
});

/** Settings → Connections with the This computer section showing; returns the section. */
async function openThisComputer(page: Page) {
  await page.goto(`${origin}/index.html#/settings/connections`);
  const section = page.locator("section#this-computer");
  await expect(section).toBeVisible({ timeout: 30_000 });
  return section;
}

/** Runs the pairing page's command and waits for Connected; logs the terminal. */
async function connectWithShownCommand(page: Page, host: TsHost, note: (line: string) => void): Promise<void> {
  const { command, fingerprint } = await readCommand(page);
  const run = runCommand(host, command);
  note(`$ ${command}\n${run.stdout}${run.stderr}(exit ${run.status})`);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain(`key ${fingerprint}`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
}

test("Settings → Connections → This computer: name, address, port, version and state; Forget and Pair again go through the pairing page", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(thisComputerDir, { recursive: true });
  const log: Array<string> = [];
  const note = (line: string) => {
    log.push(line);
    console.log(line);
  };
  host = await startTsHost({ hostName: "Studio computer" });
  loaded = await launchWithExtension();
  const page = await loaded.context.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${origin}/pair.html`);
  await showCommand(page, host);
  await connectWithShownCommand(page, host, note);

  // About keeps Cupola's version and the legal rows; the computer is no longer there.
  await page.goto(`${origin}/index.html#/settings/about`);
  await expect(page.getByText("Open source licenses").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("section#cupola-update")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("section#this-computer")).toHaveCount(0);
  await page.screenshot({ path: Path.join(thisComputerDir, "0-about-without-computer.png"), fullPage: true });
  note("about: no This computer section");

  // The sidebar's Connections, at the place T3 keeps its connections page (after Code, before
  // Maintenance), opens the page with the computer on it.
  const navItem = page.locator('[data-settings-section="/settings/connections"]');
  await expect(navItem).toHaveText("Connections");
  const order = await page.locator("[data-settings-section]").evaluateAll((items) => items.map((item) => item.getAttribute("data-settings-section")));
  note(`settings sidebar: ${order.join(" ")}`);
  expect(order.indexOf("/settings/connections")).toBe(order.indexOf("/settings/worktrees") + 1);
  expect(order.indexOf("/settings/maintenance")).toBe(order.indexOf("/settings/connections") + 1);
  await navItem.click();
  await expect(page).toHaveURL(`${origin}/index.html#/settings/connections`);
  await expect(navItem).toHaveAttribute("aria-current", "page");

  // Connected: what the section says about the computer.
  let section = await openThisComputer(page);
  await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await expect(page.getByTestId("this-computer-name")).toHaveText("Studio computer");
  await expect(page.getByTestId("this-computer-address")).toHaveText("127.0.0.1");
  await expect(page.getByTestId("this-computer-port")).toHaveText(String(host.port));
  await expect(page.getByTestId("this-computer-state")).toHaveText("Connected");
  await expect(page.getByTestId("this-computer-version")).not.toHaveText("Shown once Cupola connects", { timeout: 30_000 });
  await expect(page.getByTestId("this-computer-pair-again")).toBeVisible();
  await expect(page.getByTestId("this-computer-forget")).toBeVisible();
  note(`settings (connected): ${(await section.innerText()).replace(/\s*\n\s*/g, " | ")}`);
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: Path.join(thisComputerDir, "1-connections-connected.png") });

  // Forget this computer: the pairing page forgets it and offers to connect; connecting there pairs again.
  await page.getByTestId("this-computer-forget").click();
  await expect(page).toHaveURL(`${origin}/pair.html`, { timeout: 30_000 });
  await expect(page.getByTestId("pair-forgot")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("pair-local-connect")).toBeVisible();
  const status = await page.evaluate(() => chrome.runtime.sendMessage({ t: "cupola.pair.status" }) as Promise<{ state: string }>);
  expect(status.state).toBe("none");
  note("forget: the pairing page shows Connect this browser; the worker has nothing paired");
  await page.screenshot({ path: Path.join(thisComputerDir, "2-forgot.png") });
  await page.getByTestId("pair-local-connect").click();
  await connectWithShownCommand(page, host, note);
  await page.screenshot({ path: Path.join(thisComputerDir, "3-connected-after-forget.png") });

  // Pair again from Settings: the pairing page forgets and asks the same computer for a new code at once.
  section = await openThisComputer(page);
  await expect(page.getByTestId("this-computer-state")).toHaveText("Connected", { timeout: 30_000 });
  await page.getByTestId("this-computer-pair-again").click();
  await expect(page).toHaveURL(`${origin}/pair.html`, { timeout: 30_000 });
  await connectWithShownCommand(page, host, note);
  await page.screenshot({ path: Path.join(thisComputerDir, "4-connected-after-pair-again.png") });
  // Each new pairing replaced the last on the computer's side as far as this browser is concerned:
  // the section still names one computer, connected.
  section = await openThisComputer(page);
  await expect(page.getByTestId("this-computer-state")).toHaveText("Connected", { timeout: 30_000 });
  await expect(page.getByTestId("this-computer-port")).toHaveText(String(host.port));

  // The computer's Cupola stops while Settings is open: the section says why, as the new tab does.
  await host.stop();
  host = undefined;
  await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "reconnecting", { timeout: 60_000 });
  await expect(page.getByTestId("this-computer-state")).toHaveText("Reconnecting");
  await expect(page.getByTestId("this-computer-reason")).toHaveText(NOT_RUNNING, { timeout: 30_000 });
  await expect(section.getByTestId("reconnect-start")).toHaveText("Start Cupola");
  await expect(page.getByTestId("this-computer-pair-again")).toBeVisible();
  await expect(page.getByTestId("this-computer-forget")).toBeVisible();
  note(`settings (reconnecting): ${(await section.innerText()).replace(/\s*\n\s*/g, " | ")}`);
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: Path.join(thisComputerDir, "5-connections-reconnecting.png") });
  FS.writeFileSync(Path.join(thisComputerDir, "this-computer.log"), `${log.join("\n")}\n`);
});
