/**
 * Cupola's settings area (W18-SETTINGS-SHAPE, docs/cupola-settings-map.md), against a throwaway
 * Cupola host (tsHost.ts): Settings → Connections shows This computer, Phones and browsers, Reach
 * from anywhere and Screen sharing in that order, About shows Updates, settings search finds each
 * new section, and no section says "Coming in this build" any more (every unit has landed).
 *
 * Captures go to .local/evidence/W18-SETTINGS-SHAPE/ui/<phase>/ (`CUPOLA_EVIDENCE_PHASE`, default
 * "after"); the pages are captured before anything is asserted, so a run on the base commit leaves
 * its "before" captures too.
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { expect, test } from "@playwright/test";

import { EXTENSION_ID, launchWithExtension, type LoadedExtension } from "./extension.ts";
import { readCommand, runCommand, showCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const phase = process.env.CUPOLA_EVIDENCE_PHASE ?? "after";
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-SETTINGS-SHAPE/ui", phase);

/** Connections' sections, in order, and the three that later units filled in. */
const CONNECTIONS_SECTIONS = ["this-computer", "phones-and-browsers", "reach-from-anywhere", "screen-sharing"];
const NEW_SECTIONS: ReadonlyArray<{ readonly id: string; readonly title: string }> = [
  { id: "phones-and-browsers", title: "Phones and browsers" },
  { id: "reach-from-anywhere", title: "Reach from anywhere" },
  { id: "screen-sharing", title: "Screen sharing" },
];
/** Every new section is filled in: Phones and browsers (W18-UI-PAIRING), Screen sharing (W18-UI-PERMISSIONS), Reach from anywhere (W18-UI-HOST-SETTINGS). */
const SEARCHED = NEW_SECTIONS;

test.setTimeout(180_000);

let host: TsHost | undefined;
let loaded: LoadedExtension | undefined;

test.afterEach(async () => {
  await loaded?.close();
  await host?.stop();
  loaded = undefined;
  host = undefined;
});

test("Settings: Connections holds This computer, Phones and browsers, Reach from anywhere and Screen sharing; About holds Updates", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  const log: Array<string> = [];
  const note = (line: string) => {
    log.push(line);
    console.log(line);
  };
  host = await startTsHost({ hostName: "Studio computer" });
  loaded = await launchWithExtension();
  const page = await loaded.context.newPage();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${origin}/pair.html`);
  await showCommand(page, host);
  const { command } = await readCommand(page);
  const run = runCommand(host, command);
  expect(run.status, run.stderr).toBe(0);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });

  // Capture first: the sidebar and both pages as they are.
  await page.goto(`${origin}/index.html#/settings/connections`);
  await expect(page.locator("section#this-computer")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("this-computer")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await page.locator('[data-settings-section="/settings/connections"]').waitFor();
  await page.screenshot({ path: Path.join(evidenceDir, "1-connections.png"), fullPage: true });
  await page.getByRole("navigation").filter({ has: page.locator("[data-settings-section]") }).first().screenshot({ path: Path.join(evidenceDir, "0-sidebar.png") });
  for (const id of CONNECTIONS_SECTIONS) {
    const section = page.locator(`section#${id}`);
    if ((await section.count()) === 0) continue;
    await section.scrollIntoViewIfNeeded();
    await section.screenshot({ path: Path.join(evidenceDir, `section-${id}.png`) });
  }
  const sections = await page.locator("section[id]").evaluateAll((items) => items.map((item) => item.id));
  note(`connections sections: ${sections.join(" ")}`);
  await page.goto(`${origin}/index.html#/settings/about`);
  const updates = page.locator("section#cupola-update");
  await expect(updates).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("cupola-update-status")).not.toHaveAttribute("data-state", "unknown", { timeout: 30_000 });
  await updates.scrollIntoViewIfNeeded();
  await page.screenshot({ path: Path.join(evidenceDir, "2-about.png"), fullPage: true });
  await updates.screenshot({ path: Path.join(evidenceDir, "section-cupola-update.png") });

  // Connections: Cupola's four sections, in the map's order.
  expect(sections.filter((id) => CONNECTIONS_SECTIONS.includes(id))).toEqual(CONNECTIONS_SECTIONS);
  // About: the update section is called Updates.
  await expect(updates.getByText("Updates", { exact: true })).toBeVisible();

  // Every section is filled in: none says "Coming in this build".
  await page.goto(`${origin}/index.html#/settings/connections`);
  for (const { id, title } of NEW_SECTIONS) {
    const section = page.locator(`section#${id}`);
    await expect(section).toBeVisible({ timeout: 30_000 });
    await expect(section.getByText(title, { exact: true }).first()).toBeVisible();
    await expect(section.getByText("Coming in this build")).toHaveCount(0);
    note(`${id}: ${(await section.innerText()).replace(/\s*\n\s*/g, " | ")}`);
  }

  // Settings search finds each new section and opens it on Connections.
  for (const { id, title } of SEARCHED) {
    await page.goto(`${origin}/index.html#/settings/about`);
    const search = page.getByRole("combobox", { name: "Search settings" });
    await search.fill(title);
    const result = page.getByRole("option", { name: new RegExp(title) }).first();
    await expect(result).toBeVisible({ timeout: 30_000 });
    if (id === "screen-sharing") await page.screenshot({ path: Path.join(evidenceDir, "3-search.png") });
    await result.click();
    await expect(page).toHaveURL(new RegExp(`#/settings/connections`), { timeout: 30_000 });
    await expect(page.locator(`section#${id}`)).toBeVisible({ timeout: 30_000 });
    note(`search "${title}": opens Connections at ${id}`);
  }
  FS.writeFileSync(Path.join(evidenceDir, "settings-shape.log"), `${log.join("\n")}\n`);
});
