/**
 * An HTML page from the computer in a sandboxed frame, as T3's HTML preview shows one (upstream
 * `BrowserDocumentFrame.tsx`: `<iframe sandbox="allow-scripts allow-forms">`, `src` set before
 * `sandbox`, before the frame is in the page). Chromium never sends an opaque-origin frame's
 * requests to the extension's worker, so the tab reads the page and its relative files through the
 * worker and the frame shows it in Cupola's manifest sandbox page (extension/src/app/sandboxedFrames.ts,
 * extension/sandbox/). The page must show with its pictures (its subfolders' too), stylesheet and
 * scripts, keep its opaque origin, reach no extension API, and still talk to the tab as T3's pages do.
 *
 * Captures go to .local/evidence/W18-CHROME-RENDER-SCRIPTS/ui/.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import * as Zlib from "node:zlib";
import { chromium, expect, test, type BrowserContext, type Frame, type Page } from "@playwright/test";

import { htmlRenderTheme, htmlRenderThemeFragment, injectHtmlRenderBootstrap } from "../../../t3/upstream/packages/shared/src/htmlRender.ts";
import { T3_CODE_DARK_THEME_COLORS } from "../../../t3/upstream/packages/shared/src/themePalettes.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-CHROME-RENDER-SCRIPTS/ui");
const capturePrefix = process.env.CUPOLA_CAPTURE_PREFIX ?? "after";

test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);

/** A real PNG of one colour: signature, IHDR, one IDAT, IEND, with their checksums. */
function png(width: number, height: number, [red, green, blue]: readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", Zlib.deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Garden report</title><link rel="stylesheet" href="report.css"></head>
<body><h1 id="title">Garden report</h1><p>Tomatoes are ripening.</p>
<img id="chart" src="chart.png" alt="Chart" width="160" height="96"><div id="swatch"></div>
<a id="more" href="details.html">Details</a></body></html>`;
const CSS = `body { font-family: sans-serif; padding: 16px; }
h1 { color: rgb(30, 110, 60); }
#swatch { width: 48px; height: 48px; background-image: url("swatch.png"); }`;

/**
 * An `html_render` page in a subfolder of the Project, with T3's own bootstrap written in as T3
 * writes it (theme from the fragment, height and link messages to the tab): an inline script draws
 * a bar chart into a canvas; a picture and a script file sit in folders below it.
 */
const CHART_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Harvest chart</title>
<style>body { font-family: sans-serif; margin: 16px; } figure { margin: 0; display: flex; gap: 16px; align-items: flex-end; }</style></head>
<body><h1 id="title">Harvest by week</h1>
<figure><canvas id="bars" width="360" height="200" aria-label="Harvest bar chart"></canvas>
<img id="leaf" src="images/leaf.png" alt="Leaf" width="64" height="64"></figure>
<p id="drawn">The chart did not draw.</p><p id="label">The script file did not run.</p>
<p><a id="source" href="https://example.com/harvest">Where these numbers come from</a></p>
<script>
  const weeks = [["W1", 4], ["W2", 7], ["W3", 11], ["W4", 9], ["W5", 14]];
  const canvas = document.getElementById("bars");
  const pen = canvas.getContext("2d");
  pen.fillStyle = "rgb(255, 255, 255)";
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.strokeStyle = "rgb(120, 120, 120)";
  pen.beginPath(); pen.moveTo(32, 8); pen.lineTo(32, 176); pen.lineTo(352, 176); pen.stroke();
  pen.font = "12px sans-serif";
  weeks.forEach(([week, kilos], index) => {
    const height = kilos * 11;
    pen.fillStyle = "rgb(30, 110, 60)";
    pen.fillRect(48 + index * 60, 176 - height, 40, height);
    pen.fillStyle = "rgb(40, 40, 40)";
    pen.fillText(week, 56 + index * 60, 192);
    pen.fillText(String(kilos), 60 + index * 60, 170 - height);
  });
  document.getElementById("drawn").textContent = "Drawn by the page's own script.";
</script>
<script src="scripts/label.js" defer></script>
</body></html>`;
const CHART_LABEL_SCRIPT = `document.getElementById("label").textContent = "Labelled by scripts/label.js after " + document.readyState + ".";`;

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let workspaceRoot = "";
const pageLog: Array<string> = [];

async function t3Call<T>(target: Page, tag: string, payload: unknown): Promise<T> {
  return target.evaluate(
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

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  host = await startTsHost({ hostName: "Studio computer" });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-render-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1000, height: 700 },
    args: extensionArgs(),
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  const created = await t3Call<{ workspaceRoot: string }>(page, "projects.createNew", { name: "garden-project" });
  workspaceRoot = created.workspaceRoot;
  FS.writeFileSync(Path.join(workspaceRoot, "report.html"), PAGE);
  FS.writeFileSync(Path.join(workspaceRoot, "report.css"), CSS);
  FS.writeFileSync(Path.join(workspaceRoot, "chart.png"), png(80, 48, [220, 120, 20]));
  FS.writeFileSync(Path.join(workspaceRoot, "swatch.png"), png(48, 48, [40, 90, 200]));
  FS.mkdirSync(Path.join(workspaceRoot, "harvest/images"), { recursive: true });
  FS.mkdirSync(Path.join(workspaceRoot, "harvest/scripts"), { recursive: true });
  FS.writeFileSync(Path.join(workspaceRoot, "harvest/chart.html"), injectHtmlRenderBootstrap(CHART_PAGE));
  FS.writeFileSync(Path.join(workspaceRoot, "harvest/images/leaf.png"), png(64, 64, [90, 170, 60]));
  FS.writeFileSync(Path.join(workspaceRoot, "harvest/scripts/label.js"), CHART_LABEL_SCRIPT);
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.join("\n")}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
});

test("an HTML page from the computer shows in a sandboxed frame with its picture and stylesheet", async () => {
  const { relativeUrl } = await t3Call<{ relativeUrl: string }>(page, "assets.createUrl", {
    resource: { _tag: "draft-workspace-file", cwd: workspaceRoot, path: "report.html" },
  });
  // As upstream's HtmlRenderDocument writes it: T3's address with a theme fragment, `src` before `sandbox`.
  await page.evaluate((address) => {
    const frame = document.createElement("iframe");
    frame.id = "cupola-render-test";
    frame.setAttribute("src", address);
    frame.setAttribute("title", "Garden report");
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.style.cssText = "position:fixed;inset:40px;width:calc(100% - 80px);height:calc(100% - 80px);z-index:2147483647;background:white;border:1px solid #888";
    document.body.append(frame);
  }, `http://this-computer.cupola.invalid${relativeUrl}#theme=light`);
  const element = page.locator("#cupola-render-test");
  // Nothing loosened the sandbox.
  await expect(element).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  const frame = (await (await element.elementHandle())!.contentFrame()) as Frame;
  await expect(frame.locator("#title")).toHaveText("Garden report", { timeout: 30_000 });
  // The relative picture and the stylesheet (and the picture it names) came from the computer.
  await expect.poll(() => frame.locator("#chart").evaluate((image) => (image as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(80);
  await expect(frame.locator("#title")).toHaveCSS("color", "rgb(30, 110, 60)");
  await expect(frame.locator("#swatch")).toHaveCSS("background-image", /^url\("data:image\/png;base64,/);
  // The page keeps its opaque origin and reaches no extension API; what it links to resolves to the computer's file address.
  const inside = await frame.evaluate(() => ({
    origin: self.origin,
    runtime: typeof (globalThis as { chrome?: { runtime?: { sendMessage?: unknown } } }).chrome?.runtime?.sendMessage,
    storage: (() => {
      try {
        return typeof localStorage;
      } catch {
        return "blocked";
      }
    })(),
    link: (document.getElementById("more") as HTMLAnchorElement).href,
  }));
  expect(inside.origin).toBe("null");
  expect(inside.runtime).toBe("undefined");
  expect(inside.storage).toBe("blocked");
  expect(inside.link).toMatch(new RegExp(`^${origin}/computer-file/api/assets/[^/]+/details\\.html$`));
  await page.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-html-render.png`) });
});

test("a page's own scripts run in the sandboxed frame, its subfolders' files load, and its messages reach the tab", async () => {
  const { relativeUrl } = await t3Call<{ relativeUrl: string }>(page, "assets.createUrl", {
    resource: { _tag: "draft-workspace-file", cwd: workspaceRoot, path: "harvest/chart.html" },
  });
  // The tab listens as T3's frame does: a message counts only from the frame's own window.
  await page.evaluate(() => {
    const seen: Array<{ method: string | undefined; params: Record<string, unknown> | undefined }> = [];
    (window as unknown as { cupolaTestMessages: typeof seen }).cupolaTestMessages = seen;
    window.addEventListener("message", (event) => {
      const frame = document.getElementById("cupola-render-scripted") as HTMLIFrameElement | null;
      const data = event.data as { jsonrpc?: string; method?: string; params?: Record<string, unknown> } | null;
      if (frame !== null && event.source === frame.contentWindow && data?.jsonrpc === "2.0") seen.push({ method: data.method, params: data.params });
    });
  });
  type Seen = { method: string | undefined; params: Record<string, unknown> | undefined };
  const messages = () => page.evaluate(() => (window as unknown as { cupolaTestMessages: Array<Seen> }).cupolaTestMessages);
  // As upstream's HtmlRenderFrame addresses it: T3's theme in the fragment (dark, so it differs from the headless default).
  const theme = htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark");
  await page.evaluate((address) => {
    const frame = document.createElement("iframe");
    frame.id = "cupola-render-scripted";
    frame.setAttribute("src", address);
    frame.setAttribute("title", "Harvest chart");
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.style.cssText = "position:fixed;inset:40px;width:calc(100% - 80px);height:calc(100% - 80px);z-index:2147483647;background:white;border:1px solid #888";
    document.body.append(frame);
  }, `http://this-computer.cupola.invalid${relativeUrl}${htmlRenderThemeFragment(theme)}`);
  const element = page.locator("#cupola-render-scripted");
  await expect(element).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  const frame = (await (await element.elementHandle())!.contentFrame()) as Frame;
  await expect(frame.locator("#title")).toHaveText("Harvest by week", { timeout: 30_000 });
  // The inline script ran and drew: a bar's middle is its green, the canvas around it white.
  await expect(frame.locator("#drawn")).toHaveText("Drawn by the page's own script.", { timeout: 30_000 });
  const pixels = await frame.locator("#bars").evaluate((canvas) => {
    const pen = (canvas as HTMLCanvasElement).getContext("2d")!;
    return { bar: [...pen.getImageData(300, 160, 1, 1).data], blank: [...pen.getImageData(20, 20, 1, 1).data] };
  });
  expect(pixels).toEqual({ bar: [30, 110, 60, 255], blank: [255, 255, 255, 255] });
  // The picture in images/ and the deferred script file in scripts/ came from the computer.
  await expect.poll(() => frame.locator("#leaf").evaluate((image) => (image as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(64);
  await expect(frame.locator("#label")).toHaveText("Labelled by scripts/label.js after interactive.", { timeout: 30_000 });
  // T3's bootstrap ran: it took the theme from the fragment and told the tab the page's height.
  await expect(frame.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect.poll(async () => (await messages()).some((m) => m.method === "ui/notifications/size-changed" && Number(m.params?.["height"]) > 200), { timeout: 30_000 }).toBe(true);
  // Opaque origin, no extension API at all, no storage.
  const inside = await frame.evaluate(() => ({
    origin: self.origin,
    chrome: typeof (globalThis as { chrome?: { runtime?: unknown } }).chrome?.runtime,
    storage: (() => {
      try {
        return typeof localStorage;
      } catch {
        return "blocked";
      }
    })(),
  }));
  expect(inside).toEqual({ origin: "null", chrome: "undefined", storage: "blocked" });
  await page.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-scripted-chart.png`) });
  // The worker answers a subfolder's file, and refuses a path that climbs out of the page's folder.
  const token = /^\/api\/assets\/([^/]+)\//.exec(relativeUrl)![1]!;
  const statuses = await page.evaluate(
    async ({ base }) => {
      const status = async (path: string) => (await fetch(`${base}/${path}`)).status;
      return { leaf: await status("images/leaf.png"), up: await status("%2e%2e/report.css"), encoded: await status("images%2F..%2F..%2Freport.css") };
    },
    { base: `${origin}/computer-file/api/assets/${token}` },
  );
  expect(statuses).toEqual({ leaf: 200, up: 404, encoded: 404 });
  // A click on a web link asks the tab to open it (T3's link message), and the frame stays on the page.
  await frame.locator("#source").click();
  await expect.poll(async () => (await messages()).find((m) => m.method === "ui/open-link")?.params?.["url"], { timeout: 30_000 }).toBe("https://example.com/harvest");
  await expect(frame.locator("#title")).toHaveText("Harvest by week");
  await page.evaluate(() => document.getElementById("cupola-render-scripted")?.remove());
});

/** Adds a frame to the tab as upstream writes one: `src` first, then `sandbox` when given. */
async function addFrame(id: string, address: string, sandbox: string | null): Promise<Frame> {
  await page.evaluate(
    ({ id, address, sandbox }) => {
      document.getElementById(id)?.remove();
      const frame = document.createElement("iframe");
      frame.id = id;
      frame.setAttribute("src", address);
      if (sandbox !== null) frame.setAttribute("sandbox", sandbox);
      frame.style.cssText = "position:fixed;left:40px;top:40px;width:600px;height:300px;z-index:2147483647;background:white";
      document.body.append(frame);
    },
    { id, address, sandbox },
  );
  return (await (await page.locator(`#${id}`).elementHandle())!.contentFrame()) as Frame;
}

test("a sandboxed frame says why when the computer refuses the page", async () => {
  const frame = await addFrame("cupola-render-refused", "http://this-computer.cupola.invalid/api/assets/not-a-token/report.html", "allow-scripts allow-forms");
  await expect(frame.locator("body")).toHaveText(/^This file could not be shown\. This file link has expired or the file is gone\. Open it again\.$/, { timeout: 30_000 });
  await page.evaluate(() => document.getElementById("cupola-render-refused")?.remove());
});

test("a frame that is not sandboxed still loads the computer's file by its address", async () => {
  const { relativeUrl } = await t3Call<{ relativeUrl: string }>(page, "assets.createUrl", {
    resource: { _tag: "draft-workspace-file", cwd: workspaceRoot, path: "report.html" },
  });
  const frame = await addFrame("cupola-render-open", `http://this-computer.cupola.invalid${relativeUrl}`, null);
  await expect(frame.locator("#title")).toHaveText("Garden report", { timeout: 30_000 });
  expect(frame.url()).toBe(`${origin}/computer-file${relativeUrl}`);
  await expect(page.locator("#cupola-render-open")).not.toHaveAttribute("srcdoc", /./);
  await page.evaluate(() => document.getElementById("cupola-render-open")?.remove());
});
