/**
 * The first-run check for a Cupola.app from scripts/package-t3-mac.sh: Cupola for Chrome connects to the
 * app's host with "Connect this browser" and the owner's click on the app's "Allow" alert; no link, no
 * terminal. Then "Don't Allow" refuses a second browser.
 *
 *   (cd clients/chrome && bun run build)
 *   bun distribution/macos/app/accept-allow.ts .local/release/t3-mac/Cupola.app
 *
 * Installs a copy of the staging app on a throwaway home and data folder (loopback only, port 3787), runs
 * its host (`cupola start --foreground` inside the app), and loads the built extension in Playwright's
 * Chromium (new headless). Nothing in an agent's session may click a window (no Accessibility, no screen
 * capture), so the copy's launcher is Launcher.swift built with -D CUPOLA_RENDER_ALERT: the same alert,
 * drawn into a PNG from its own window and answered Allow (then Don't Allow). The LaunchServices start
 * is accept-install.sh's. Captures go to .local/evidence/PACK-MAC/ui/allow/. PASS/FAIL per check.
 */
import { spawn, spawnSync } from "node:child_process";
import * as FS from "node:fs";
import * as Path from "node:path";

import { launchWithExtension } from "../../../clients/chrome/tests/browser/extension.ts";

const REPO = Path.resolve(import.meta.dir, "../../..");
const source = Path.resolve(process.argv[2] ?? Path.join(REPO, ".local/release/t3-mac/Cupola.app"));
const port = Number(process.env.CUPOLA_ACCEPT_PORT ?? "3787");
const evidence = Path.join(REPO, ".local/evidence/PACK-MAC/ui/allow");
FS.mkdirSync(evidence, { recursive: true });

const work = FS.realpathSync(FS.mkdtempSync("/tmp/cupola-allow-"));
const app = Path.join(work, "Applications", "Cupola.app");
const appEnv = {
  HOME: Path.join(work, "home"),
  WONDER_DATA_DIR: Path.join(work, "data"),
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "C.UTF-8",
};
let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) failures += 1;
};
const cupola = (args: ReadonlyArray<string>) => {
  const ran = spawnSync(Path.join(app, "Contents/MacOS/cupola"), [...args], { env: appEnv, encoding: "utf8" });
  console.log(`$ cupola ${args.join(" ")}  (exit ${ran.status})\n${`${ran.stdout}${ran.stderr}`.trim()}`);
  return ran;
};
const wait = async (what: string, condition: () => boolean | Promise<boolean>, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(200);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

/**
 * The acceptance copy's alert (Launcher.swift built with -D CUPOLA_RENDER_ALERT) draws its own window
 * into `capture` and answers; this waits for that picture.
 */
async function answer(capture: string): Promise<void> {
  const path = Path.join(evidence, capture);
  await wait(`the alert (${capture})`, () => FS.existsSync(path) && FS.statSync(path).size > 0, 20_000);
}

/** Runs the app's host in the foreground from this session, its alert drawn into `capture` and answered `reply`. */
let host: ReturnType<typeof spawn> | undefined;
async function startHost(capture: string, reply: "allow" | "deny"): Promise<void> {
  FS.rmSync(Path.join(evidence, capture), { force: true });
  const log = FS.openSync(Path.join(work, "host.log"), "a");
  host = spawn(Path.join(app, "Contents/MacOS/cupola"), ["start", "--foreground"], {
    env: { ...appEnv, CUPOLA_RENDER_ALERT_PNG: Path.join(evidence, capture), CUPOLA_RENDER_ALERT_ANSWER: reply },
    stdio: ["ignore", log, log],
  });
  await wait("the host", () => fetch(`http://127.0.0.1:${port}/healthz`).then((response) => response.ok, () => false));
}
async function stopHost(): Promise<void> {
  if (host === undefined) return;
  const exited = new Promise((resolve) => host!.once("exit", resolve));
  host.kill("SIGTERM");
  await exited;
  host = undefined;
}

let close: (() => Promise<void>) | undefined;
try {
  FS.mkdirSync(appEnv.HOME, { recursive: true });
  check("installed a copy of the app", spawnSync("/usr/bin/ditto", [source, app]).status === 0, app);
  // The acceptance launcher: the shipped source with the alert drawn to a picture and answered, since
  // nothing here may click it (no Accessibility or screen access in this session).
  const launcher = Path.join(app, "Contents/MacOS/cupola");
  const built = spawnSync("swiftc", ["-O", "-D", "CUPOLA_RENDER_ALERT", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14`,
    Path.join(REPO, "distribution/macos/app/Launcher.swift"), "-o", launcher], { encoding: "utf8" });
  check("built the acceptance launcher (CUPOLA_RENDER_ALERT)", built.status === 0, built.stderr.trim());
  cupola(["setup", "--tunnel", "none", "--origin", "https://cupola-allow.invalid", "--listen", `127.0.0.1:${port}`]);
  await startHost("3-allow-alert.png", "allow");

  const loaded = await launchWithExtension();
  close = loaded.close;
  const origin = `chrome-extension://${loaded.extensionId}`;
  const page = await loaded.context.newPage();
  // The port first, from a page that asks no host anything (the pairing page asks at once).
  await page.goto(`${origin}/newtab.html`);
  await page.evaluate((chosen) => localStorage.setItem("cupola.pair.port", chosen), String(port));
  await page.goto(`${origin}/pair.html`);
  const connect = page.getByTestId("pair-local-connect");
  // With nothing paired the page asks the computer at once; with Cupola.app that is the Allow alert.
  await page.getByTestId("pair-local-waiting").waitFor({ timeout: 30_000 });
  await page.screenshot({ path: Path.join(evidence, "1-pair-page.png"), fullPage: true });
  check("the pairing page asks Cupola on this computer at once (no command shown with the app)", (await page.getByTestId("pair-command").count()) === 0);
  await page.screenshot({ path: Path.join(evidence, "2-waiting-for-allow.png"), fullPage: true });
  await answer("3-allow-alert.png");
  check("the host showed the app's alert for Chrome (3-allow-alert.png) and the owner chose Allow", true);
  await page.getByTestId("pair-connected").and(page.locator('[data-connection="connected"]')).waitFor({ timeout: 30_000 });
  await page.screenshot({ path: Path.join(evidence, "4-connected.png"), fullPage: true });
  check("after Allow the page says Connected", (await page.getByTestId("pair-connected").textContent())?.startsWith("Connected") === true);

  await page.getByTestId("pair-open").click();
  await page.waitForURL(`${origin}/index.html**`, { timeout: 30_000 });
  await page.waitForFunction(() => document.title === "Cupola", undefined, { timeout: 30_000 });
  await Bun.sleep(1_500);
  await page.screenshot({ path: Path.join(evidence, "5-cupola-open.png"), fullPage: true });
  check("Open Cupola loads the app over the sealed channel", (await page.title()) === "Cupola");
  const capability = FS.readFileSync(Path.join(appEnv.WONDER_DATA_DIR, "headless/loopback-capability"), "utf8").trim();
  const listed = (await (
    await fetch(`http://127.0.0.1:${port}/api/v1/devices`, { headers: { "x-wonder-loopback-capability": capability } })
  ).json()) as Array<{ id: string; label: string; kind?: string }>;
  console.log(`devices: ${JSON.stringify(listed.map((device) => ({ label: device.label, kind: device.kind })))}`);
  check("the host's device list has this browser", listed.some((device) => device.kind === "browser"));

  // A second browser, refused: forget this one and ask again, then Don't Allow.
  await stopHost();
  await startHost("6-dont-allow-alert.png", "deny");
  await page.goto(`${origin}/pair.html`);
  await page.getByTestId("pair-forget").click();
  await connect.waitFor({ timeout: 15_000 });
  await connect.click();
  await page.getByTestId("pair-local-waiting").waitFor({ timeout: 15_000 });
  await answer("6-dont-allow-alert.png");
  const refused = page.getByRole("alert");
  await refused.waitFor({ timeout: 30_000 });
  await page.screenshot({ path: Path.join(evidence, "7-refused.png"), fullPage: true });
  check("after Don't Allow the page says it was refused", (await refused.textContent())?.includes("did not allow this browser") === true, (await refused.textContent()) ?? "");
} catch (error) {
  check("the run finished", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  await close?.();
  await stopHost();
  FS.rmSync(work, { recursive: true, force: true });
}
console.log(`captures: ${evidence}`);
console.log(failures === 0 ? "accept-allow: all checks passed" : `accept-allow: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
