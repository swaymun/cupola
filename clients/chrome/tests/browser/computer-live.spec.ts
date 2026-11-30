/**
 * Cupola for Chrome watches and controls a real window, end to end: a throwaway X display (Xvfb)
 * with one throwaway xterm window, a throwaway Cupola host (tsHost.ts) whose computer view runs the
 * real Linux helper (native/computer-use-linux, the Python backend), and the extension in a
 * throwaway profile. The picture crosses real WebRTC from the helper to the panel's video; clicks
 * and typing cross the host's control lease to xdotool.
 *
 * One run, in order: pair; open a chat (T3's replay agent, no model); the Computer panel lists the
 * throwaway window; watching it shows it live; Take control, a click and typing reach it; with no
 * input on the computer (no xdotool, as the helper reports it), the view says why in the computer's
 * own sentence, offers no control, and nothing reaches the window.
 *
 * Linux only, and only when `CUPOLA_TEST_COMPUTER_PYTHON` names a Python with the helper's
 * requirements (native/computer-use-linux/requirements.txt) and Xvfb, xterm and xdotool are installed:
 *
 *   python3 -m venv /tmp/cuv && /tmp/cuv/bin/pip install -r native/computer-use-linux/requirements.txt
 *   CUPOLA_TEST_COMPUTER_PYTHON=/tmp/cuv/bin/python bun run test:browser computer-live
 *
 * Each step's clip (Playwright's recording of the page) and captures go to
 * .local/evidence/W18-CHROME-WATCH-COMPUTER/.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { hostNode, REPLAY_AGENT, startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const repo = Path.resolve(import.meta.dirname, "../../../..");
const evidenceDir = Path.join(repo, ".local/evidence/W18-CHROME-WATCH-COMPUTER");
const HELPER = Path.join(repo, "native/computer-use-linux/wonder_computer_linux.py");
const WINDOW_TITLE = "Cupola throwaway window";
const TYPED = "hello from cupola chrome";
/** The host's sentence when the computer has no xdotool (computer-sessions `blockedControlCapability`). */
const NO_INPUT_REASON = "Install xdotool on this computer to enable input, then reopen this view.";
const python = process.env.CUPOLA_TEST_COMPUTER_PYTHON ?? "";

const which = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;
const available = (): boolean =>
  process.platform === "linux" && python !== "" && FS.existsSync(python) && ["Xvfb", "xterm", "xdotool"].every(which);

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

let host: TsHost;
let context: BrowserContext;
let profile = "";
let scratch = "";
let display = "";
let typedFile = "";
let helperBin = "";
const children: Array<ChildProcess> = [];
const pageLog: Array<string> = [];
let chatUrl = "";

/** The helper the host starts per view: the Python backend on the throwaway display, with or without input. */
function writeHelper(input: boolean): void {
  FS.writeFileSync(
    helperBin,
    [
      "#!/bin/sh",
      // Without xdotool on its PATH the helper reports `xdotool_required`, as on a computer without it.
      input ? "" : "PATH=/nonexistent; export PATH",
      `exec "${python}" "${HELPER}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}

const x = (args: ReadonlyArray<string>) => spawnSync("xdotool", args, { env: { ...process.env, DISPLAY: display }, encoding: "utf8" });

async function newPage(name: string): Promise<Page> {
  const page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${name} ${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => pageLog.push(`${name} uncaught: ${error.stack ?? error.message}`));
  return page;
}

/** Closes the page and keeps its recording as the step's clip. */
async function keepClip(page: Page, name: string): Promise<void> {
  const video = page.video();
  await page.close();
  if (video !== null) await video.saveAs(Path.join(evidenceDir, name));
}

/** Opens the chat's right panel on the Computer surface. */
async function openComputerPanel(page: Page) {
  await page.goto(chatUrl);
  const panel = page.getByTestId("computer-panel");
  const toggle = page.getByRole("button", { name: "Toggle right panel" });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  // The right panel keeps its surface from the last page: open it only when it is not showing already.
  const restored = await panel.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  if (!restored) {
    const launcher = page.getByLabel("Open a surface");
    if (!(await launcher.isVisible())) await toggle.click();
    await expect(launcher.or(panel)).toBeVisible({ timeout: 20_000 });
    if (await launcher.isVisible()) await launcher.getByText("Computer", { exact: true }).click();
  }
  await expect(panel.getByTestId("computer-sources")).toContainText(WINDOW_TITLE, { timeout: 60_000 });
  return panel;
}

/** Chooses the throwaway window and waits for its picture to play. */
async function watchWindow(page: Page) {
  const panel = await openComputerPanel(page);
  await panel.getByRole("button", { name: new RegExp(WINDOW_TITLE) }).click();
  const viewer = page.getByTestId("computer-viewer");
  await expect(viewer).toHaveAttribute("data-phase", "live", { timeout: 60_000 });
  await expect(viewer.getByTestId("computer-view-status")).toHaveText("Live");
  return viewer;
}

/** The picture's size and how far it has played: frames keep arriving while this grows. */
const played = (page: Page) =>
  page.getByTestId("computer-picture").locator("video").evaluate((video: HTMLVideoElement) => ({
    width: video.videoWidth,
    height: video.videoHeight,
    time: video.currentTime,
    frames: video.getVideoPlaybackQuality().totalVideoFrames,
  }));

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  test.skip(!available(), "Linux with CUPOLA_TEST_COMPUTER_PYTHON, Xvfb, xterm and xdotool only (see the header).");
  FS.mkdirSync(evidenceDir, { recursive: true });
  scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-computer-live-"));
  typedFile = Path.join(scratch, "typed.txt");
  FS.writeFileSync(typedFile, "");
  // A throwaway display no one else uses.
  const number = 90 + Math.floor(Math.random() * 9);
  display = `:${number}`;
  const xvfb = spawn("Xvfb", [display, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], { stdio: "ignore" });
  children.push(xvfb);
  await expect.poll(() => FS.existsSync(`/tmp/.X11-unix/X${number}`), { timeout: 15_000 }).toBe(true);
  // The throwaway window: what is typed into it lands in typed.txt.
  const window = spawn(
    "xterm",
    ["-T", WINDOW_TITLE, "-geometry", "70x16+80+80", "-fa", "Monospace", "-fs", "14", "-e", "sh", "-c", `echo "${WINDOW_TITLE}: type here"; cat > "${typedFile}"`],
    { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
  );
  children.push(window);
  await expect.poll(() => x(["search", "--name", WINDOW_TITLE]).stdout.trim() !== "", { timeout: 15_000 }).toBe(true);

  helperBin = Path.join(scratch, "computer-helper");
  writeHelper(true);
  host = await startTsHost({
    env: {
      WONDER_COMPUTER_USE_ENABLED: "1",
      WONDER_COMPUTER_USE_BIN: helperBin,
      DISPLAY: display,
      WONDER_COMPUTER_DISPLAY: display,
    },
  });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-live-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    recordVideo: { dir: Path.join(scratch, "video"), size: { width: 1360, height: 860 } },
    args: extensionArgs(),
  });
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  console.log(`host output (tail):\n${host?.output().slice(-6000)}`);
  for (const open of context?.pages() ?? []) {
    await open.screenshot({ path: Path.join(evidenceDir, `failure-${context.pages().indexOf(open)}.png`) }).catch(() => {});
  }
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  for (const child of children.reverse()) child.kill("SIGTERM");
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (scratch) FS.rmSync(scratch, { recursive: true, force: true });
});

test("pair and open a chat", async () => {
  const page = await newPage("setup");
  await page.goto(`${origin}/index.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  // A Project and T3's replay agent, so a chat (and its right panel) opens with no model.
  const call = <T,>(tag: string, payload: unknown) =>
    page.evaluate(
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
  await call("projects.createNew", { name: "computer-project" });
  await call("server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "devReplay",
      instance: { driver: "acpRegistry", displayName: "Replay agent", config: { source: "local", commandPath: hostNode(), commandArgs: [REPLAY_AGENT] } },
    },
  });
  await page.goto("chrome://newtab/");
  await expect(page.getByTestId("newtab-project")).toHaveAttribute("aria-label", "Project: computer-project", { timeout: 30_000 });
  await page.getByTestId("newtab-field").fill("Look at my computer");
  await page.getByTestId("newtab-field").press("ControlOrMeta+Enter");
  await expect(page).toHaveURL(new RegExp(`${origin}/index.html#/[^/]+/[^/]+$`), { timeout: 30_000 });
  chatUrl = page.url();
  await page.close();
});

test("1. Chrome shows a live view of the throwaway window", async () => {
  const page = await newPage("watch");
  const viewer = await watchWindow(page);
  const first = await played(page);
  expect(first.width).toBeGreaterThan(0);
  // Someone types in the window on the computer itself; the picture shows it as it happens. Five
  // seconds of the live picture, for the clip; frames keep arriving all along.
  x(["search", "--name", WINDOW_TITLE, "windowfocus", "--sync"]);
  x(["type", "--delay", "120", "typed on the computer itself"]);
  x(["key", "Return"]);
  await expect(async () => {
    expect(FS.readFileSync(typedFile, "utf8")).toContain("typed on the computer itself\n");
    expect((await played(page)).time).toBeGreaterThan(first.time + 5);
  }).toPass({ timeout: 20_000 });
  const after = await played(page);
  expect(after.frames).toBeGreaterThan(first.frames);
  await page.screenshot({ path: Path.join(evidenceDir, "1-live-view.png") });
  // Before control is taken nothing on the picture reaches the window.
  await expect(viewer.getByTestId("computer-control-button")).toHaveText(/Take control/, { timeout: 20_000 });
  await keepClip(page, "1-live-view.webm");
});

test("2a. with control allowed, a click and typing reach the window", async () => {
  const page = await newPage("control");
  const viewer = await watchWindow(page);
  await expect(viewer.getByTestId("computer-control-button")).toHaveText(/Take control/, { timeout: 20_000 });
  await viewer.getByTestId("computer-control-button").click();
  await expect(viewer).toHaveAttribute("data-control", "on", { timeout: 30_000 });
  await expect(viewer.getByTestId("computer-control-line")).toHaveText("You’re in control. Clicks and typing go to the window.");
  // A click at the picture's middle moves the computer's pointer onto the window and focuses it.
  const picture = viewer.getByTestId("computer-picture");
  const box = (await picture.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const geometry = x(["search", "--name", WINDOW_TITLE, "getwindowgeometry", "--shell"]).stdout;
  const value = (key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(geometry)?.[1] ?? Number.NaN);
  await expect
    .poll(() => {
      const at = /x:(\d+) y:(\d+)/.exec(x(["getmouselocation"]).stdout);
      const [px, py] = [Number(at?.[1]), Number(at?.[2])];
      return px > value("X") && px < value("X") + value("WIDTH") && py > value("Y") && py < value("Y") + value("HEIGHT");
    }, { timeout: 15_000 })
    .toBe(true);
  // Typing goes to the picture, which holds the keyboard while this browser is in control.
  await expect(picture).toBeFocused();
  await page.keyboard.type(TYPED, { delay: 60 });
  await page.keyboard.press("Enter");
  await expect.poll(() => FS.readFileSync(typedFile, "utf8"), { timeout: 20_000 }).toContain(`${TYPED}\n`);
  // The typing shows in the live picture too; the clip holds it while two more seconds play.
  const typedAt = (await played(page)).time;
  await expect.poll(async () => (await played(page)).time, { timeout: 15_000 }).toBeGreaterThan(typedAt + 2);
  await page.screenshot({ path: Path.join(evidenceDir, "2a-control-typed.png") });
  await viewer.getByTestId("computer-control-button").click();
  await expect(viewer).toHaveAttribute("data-control", "off", { timeout: 20_000 });
  await keepClip(page, "2a-control-allowed.webm");
});

test("2b. with no input on the computer, control is refused with the computer's reason", async () => {
  writeHelper(false);
  const before = FS.readFileSync(typedFile, "utf8");
  const page = await newPage("refused");
  const viewer = await watchWindow(page);
  await expect(viewer.getByTestId("computer-control-line")).toHaveText(`View only. ${NO_INPUT_REASON}`, { timeout: 30_000 });
  await expect(viewer.getByTestId("computer-control-button")).toHaveCount(0);
  // Clicks and typing on the picture go nowhere.
  const box = (await viewer.getByTestId("computer-picture").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.type("not sent", { delay: 40 });
  // Two more seconds of picture later, the window still has only what was typed before.
  const triedAt = (await played(page)).time;
  await expect.poll(async () => (await played(page)).time, { timeout: 15_000 }).toBeGreaterThan(triedAt + 2);
  expect(FS.readFileSync(typedFile, "utf8")).toBe(before);
  await page.screenshot({ path: Path.join(evidenceDir, "2b-control-refused.png") });
  await keepClip(page, "2b-control-refused.webm");
  writeHelper(true);
});
