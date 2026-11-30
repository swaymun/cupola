/**
 * Test code: pairs the extension with a throwaway host (tsHost.ts) the way a person does on Linux,
 * Windows or a Mac without Cupola.app: the connect page shows `cupola allow <code>`, the owner runs
 * it in a terminal on this computer, and the page turns to Connected by itself.
 */
import { expect, type Page } from "@playwright/test";

import type { TsHost } from "./tsHost.ts";

export interface CommandPairing {
  /** The command the page showed, as copied. */
  readonly command: string;
  /** The key fingerprint the page showed. */
  readonly fingerprint: string;
  /** What `cupola allow` printed. */
  readonly stdout: string;
}

/** On the connect page with nothing paired: points it at the host's port and waits for the command. */
export async function showCommand(page: Page, host: TsHost): Promise<{ command: string; fingerprint: string }> {
  // Nothing answers on the default port: the first-run page, where the person names the port.
  await expect(page.getByTestId("first-run-no-host")).toBeVisible({ timeout: 30_000 });
  await page.getByText("Cupola uses another port on this computer").click();
  await page.getByTestId("pair-port").fill(String(host.port));
  return readCommand(page);
}

export async function readCommand(page: Page): Promise<{ command: string; fingerprint: string }> {
  await expect(page.getByTestId("pair-command")).toBeVisible({ timeout: 30_000 });
  const command = (await page.getByTestId("pair-command").innerText()).trim();
  expect(command).toMatch(/^cupola allow [0-9]{3} [0-9]{3}$/);
  const fingerprint = (await page.getByTestId("pair-fingerprint").innerText()).trim();
  expect(fingerprint).toMatch(/^[0-9a-f]{4} [0-9a-f]{4}$/);
  return { command, fingerprint };
}

/** Runs the page's command as the owner would paste it: `cupola` and its words, unchanged. */
export function runCommand(host: TsHost, command: string): { status: number | null; stdout: string; stderr: string } {
  const [program, ...args] = command.split(" ");
  expect(program).toBe("cupola");
  const run = host.cli(args);
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The whole pairing: the command shows, runs, and the page connects with no further input. */
export async function pairWithCommand(page: Page, host: TsHost): Promise<CommandPairing> {
  const { command, fingerprint } = await showCommand(page, host);
  const run = runCommand(host, command);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain(`key ${fingerprint}`);
  await expect(page.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  return { command, fingerprint, stdout: run.stdout };
}
