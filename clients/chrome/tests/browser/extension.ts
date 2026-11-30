import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { CALL_LOG_REQUEST, type CallLogEntry } from "../../extension/src/seam/protocol.ts";

export const EXTENSION_ID = "opdmahlgoaegonlapbkioboiecjngegb";
export const extensionDir = Path.resolve(import.meta.dirname, "../../dist/extension");
export const appUrl = (id: string = EXTENSION_ID) => `chrome-extension://${id}/index.html`;

/** The port the pairing page asks first (extension/src/pages/pair/FirstRun.tsx DEFAULT_PORT). */
export const DEFAULT_HOST_PORT = 3777;

/**
 * Keeps a test browser off port 3777 on this computer. A computer that runs Cupola answers there:
 * the pairing page asks that port first, and Cupola.app then shows its owner an "Allow" alert and
 * pairs the test's throwaway profile. With this Chromium host rule nothing a page or the
 * extension's worker sends to that port reaches it: the address does not resolve, or, when a test
 * has a stand-in for the default port (fixtureHost.ts), it goes to `standInPort` instead. The page
 * still names 3777 either way.
 */
export function noLiveHost(standInPort?: number): string {
  const target = standInPort === undefined ? "~NOTFOUND" : `127.0.0.1:${standInPort}`;
  return `--host-rules=MAP 127.0.0.1:${DEFAULT_HOST_PORT} ${target}, MAP localhost:${DEFAULT_HOST_PORT} ${target}`;
}

/** The rule with no stand-in: port 3777 answers nothing. */
export const NO_LIVE_HOST = noLiveHost();

/** Chromium's arguments for a test: only the unpacked extension at `dir`, and never the computer's own Cupola. */
export const extensionArgs = (dir: string = extensionDir, standInPort?: number): Array<string> => [
  `--disable-extensions-except=${dir}`,
  `--load-extension=${dir}`,
  noLiveHost(standInPort),
];

/**
 * A request of the pairing page's first-run check (pages/pair/FirstRun.tsx) to a host on this
 * computer, on any port: Chrome logs its refused connection, or a current host's 422 to the empty
 * claim, as a console error that is not a problem.
 */
export function isFirstRunCheck(url: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/(healthz|api\/v1\/pairing\/claim)$/.test(url);
}

export interface LoggedProblem {
  readonly source: "console" | "pageerror" | "csp" | "requestfailed" | "worker" | "network";
  readonly text: string;
}

export interface LoadedExtension {
  readonly context: BrowserContext;
  readonly worker: Worker;
  readonly extensionId: string;
  /** The throwaway profile directory; it also identifies this browser's processes. */
  readonly profile: string;
  readonly close: () => Promise<void>;
}

/**
 * Starts Chromium (new headless mode) with only the unpacked Cupola extension loaded; `dir` is a
 * test's own variant of the build, by default the built extension itself. It cannot reach
 * port 3777 on this computer (`noLiveHost`).
 */
export async function launchWithExtension(
  dir: string = extensionDir,
  /** A test's own listener that is this browser's port 3777 (fixtureHost.ts `standInPort`). */
  standInPort?: number,
): Promise<LoadedExtension> {
  return launchUnpacked(dir, undefined, standInPort);
}

async function launchUnpacked(dir: string, throwaway: string | undefined, standInPort?: number): Promise<LoadedExtension> {
  if (!FS.existsSync(Path.join(dir, "manifest.json"))) {
    throw new Error(`No unpacked extension at ${dir}. Run \`bun run build\` first.`);
  }
  const profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: extensionArgs(dir, standInPort),
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  return {
    context,
    worker,
    extensionId: new URL(worker.url()).host,
    profile,
    close: async () => {
      await context.close();
      FS.rmSync(profile, { recursive: true, force: true });
      if (throwaway !== undefined) FS.rmSync(throwaway, { recursive: true, force: true });
    },
  };
}

/**
 * Records everything that would mean the page is unhealthy: errors in the page or the worker,
 * content-security-policy violations, failed loads, and any request that leaves the extension.
 *
 * `firstRunHost` (a loopback origin) allows exactly the pairing page's first-run check against it
 * (pages/pair/FirstRun.tsx): `GET /healthz` and `POST /api/v1/pairing/claim`, their failed loads when
 * nothing answers there, and the console line Chrome prints for either (a refused connection, or
 * the 422 a current host gives an empty claim).
 */
export async function watchProblems(
  page: Page,
  worker: Worker,
  options: { readonly firstRunHost?: string } = {},
): Promise<Array<LoggedProblem>> {
  const problems: Array<LoggedProblem> = [];
  const host = options.firstRunHost;
  const firstRunUrls = host === undefined ? new Set<string>() : new Set([`${host}/healthz`, `${host}/api/v1/pairing/claim`]);
  const firstRunCheck =
    host === undefined ? new Set<string>() : new Set([`GET ${host}/healthz`, `POST ${host}/api/v1/pairing/claim`]);
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    if (firstRunUrls.has(message.location().url)) return;
    problems.push({ source: "console", text: message.text() });
  });
  worker.on("console", (message) => {
    if (message.type() === "error") problems.push({ source: "worker", text: message.text() });
  });
  page.on("pageerror", (error) => problems.push({ source: "pageerror", text: String(error) }));
  page.on("request", (request) => {
    const url = request.url();
    if (firstRunCheck.has(`${request.method()} ${url}`)) return;
    if (!/^(chrome-extension|data|blob):/.test(url)) {
      problems.push({ source: "network", text: `${request.method()} ${url}` });
    }
  });
  page.on("requestfailed", (request) => {
    if (firstRunCheck.has(`${request.method()} ${request.url()}`)) return;
    problems.push({
      source: "requestfailed",
      text: `${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}`,
    });
  });

  await page.exposeFunction("__cupolaCspViolation", (text: string) => {
    problems.push({ source: "csp", text });
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report = `${event.violatedDirective} blocked ${event.blockedURI || "inline"} at ${event.sourceFile}:${event.lineNumber}`;
      void (
        window as unknown as { __cupolaCspViolation: (text: string) => void }
      ).__cupolaCspViolation(report);
    });
  });
  return problems;
}

/** The worker's count of every call tabs have made since it started. */
export function readCallLog(page: Page): Promise<ReadonlyArray<CallLogEntry>> {
  return page.evaluate(
    (request) => chrome.runtime.sendMessage(request) as Promise<ReadonlyArray<CallLogEntry>>,
    CALL_LOG_REQUEST,
  );
}
