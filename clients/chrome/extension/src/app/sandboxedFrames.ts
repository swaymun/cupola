/**
 * A page from the computer in a sandboxed frame: T3's HTML preview (upstream
 * `BrowserDocumentFrame.tsx`) shows a file in `<iframe sandbox="allow-scripts allow-forms">`, whose
 * origin is opaque. Chromium does not send an opaque-origin frame's requests to the extension's
 * service worker, so the extension's `/computer-file/…` address (computerFiles.ts) would show
 * ERR_FILE_NOT_FOUND, and so would every picture or stylesheet the page names.
 *
 * So the tab reads the page through the worker itself, and the frame loads Cupola's manifest
 * `sandbox` page (extension/sandbox/render-frame.html), which takes the page's text from the tab
 * and writes it in place of itself. A sandbox page has its own content security policy
 * (manifest.json `content_security_policy.sandbox`): the page's inline scripts and T3's own
 * (theme, height, links) run, no script loads from any other address, and like every sandbox page
 * it has an opaque origin and no extension API. The `sandbox` attribute stays as upstream wrote it.
 * The page keeps the frame's window, so its messages reach T3 as from the frame, and the sandbox
 * page's address carries the page's fragment (T3's theme).
 *
 * Files the page names relative to itself (pictures, stylesheets and what they name, media, icons,
 * its own script files), in its folder or below it, are read the same way and written into the page
 * as `data:` addresses; a `<base>` names the page's own address so anything left (links, forms)
 * resolves to the computer's file address and never to one of the extension's own files.
 *
 * A frame that is not sandboxed, or keeps its origin (`allow-same-origin`), loads its address as
 * before: the worker answers it.
 */
import { COMPUTER_FILE_PREFIX } from "../seam/protocol.ts";

/** At most this many files a page names are written into it, and at most this many bytes in all. */
const MAX_SUBRESOURCES = 200;
const MAX_INLINED_BYTES = 32 * 1024 * 1024;

const isComputerFile = (url: string): boolean => url.startsWith(`${location.origin}${COMPUTER_FILE_PREFIX}/`);

/** Whether a frame's page has an opaque origin, which the worker never answers. */
const isOpaque = (frame: HTMLIFrameElement): boolean => frame.hasAttribute("sandbox") && !frame.sandbox.contains("allow-same-origin");

/** What a frame shows when the computer does not give the page; plain text, no markup from the file. */
const unavailable = (detail: string): string => {
  const text = `This file could not be shown. ${detail}`.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><body style="font:14px system-ui,sans-serif;color:#666;margin:16px">${text}</body>`;
};

/** The worker's sentence for a refused file: `{ message }` or plain text (worker/computerFiles.ts, host/t3Files.ts). */
async function refusal(response: Response): Promise<string> {
  const type = response.headers.get("content-type") ?? "";
  try {
    if (type.startsWith("text/plain")) return await response.text();
    if (type.startsWith("application/json")) {
      const message = ((await response.json()) as { readonly message?: unknown } | null)?.message;
      if (typeof message === "string" && message !== "") return message;
    }
  } catch {
    // An unreadable answer says nothing more than its failure.
  }
  return "Open it again.";
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
};

/** Reads files the page names through the worker, each once, within the page's budget. */
class Reader {
  #files = new Map<string, Promise<{ readonly type: string; readonly bytes: Uint8Array } | undefined>>();
  #bytes = 0;

  read(url: string): Promise<{ readonly type: string; readonly bytes: Uint8Array } | undefined> {
    const known = this.#files.get(url);
    if (known !== undefined) return known;
    if (!isComputerFile(url) || this.#files.size >= MAX_SUBRESOURCES) return Promise.resolve(undefined);
    const file = (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) return undefined;
        const bytes = new Uint8Array(await response.arrayBuffer());
        this.#bytes += bytes.length;
        if (this.#bytes > MAX_INLINED_BYTES) return undefined;
        return { type: (response.headers.get("content-type") ?? "application/octet-stream").split(";", 1)[0]!.trim(), bytes };
      } catch {
        return undefined;
      }
    })();
    this.#files.set(url, file);
    return file;
  }

  async dataAddress(url: string): Promise<string | undefined> {
    const file = await this.read(url);
    return file === undefined ? undefined : `data:${file.type};base64,${toBase64(file.bytes)}`;
  }

  async text(url: string): Promise<string | undefined> {
    const file = await this.read(url);
    return file === undefined ? undefined : new TextDecoder().decode(file.bytes);
  }
}

/** An address the page names, made absolute against `base`, without its fragment; `undefined` if unparsable. */
const resolve = (value: string, base: string): string | undefined => {
  try {
    const url = new URL(value.trim(), base);
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
};

const CSS_URL = /url\(\s*(["']?)([^"')]+)\1\s*\)/g;
const CSS_IMPORT = /@import\s+(["'])([^"']+)\1/g;

/** A stylesheet's `url(…)`s and `@import`s written in as `data:` addresses (imports as `data:text/css`). */
async function inlineCss(css: string, base: string, reader: Reader, depth = 0): Promise<string> {
  const found = new Map<string, string>();
  const tasks: Array<Promise<void>> = [];
  for (const [, , value] of css.matchAll(CSS_URL)) {
    const url = value === undefined || value.startsWith("data:") ? undefined : resolve(value, base);
    if (url === undefined || found.has(value!)) continue;
    found.set(value!, value!);
    tasks.push(reader.dataAddress(url).then((data) => void (data !== undefined && found.set(value!, data))));
  }
  const imports = new Map<string, string>();
  if (depth < 4) {
    for (const [, , value] of css.matchAll(CSS_IMPORT)) {
      const url = value === undefined ? undefined : resolve(value, base);
      if (url === undefined || imports.has(value!)) continue;
      imports.set(value!, value!);
      tasks.push(
        reader.text(url).then(async (text) => {
          if (text === undefined) return;
          const inner = await inlineCss(text, url, reader, depth + 1);
          imports.set(value!, `data:text/css;base64,${toBase64(new TextEncoder().encode(inner))}`);
        }),
      );
    }
  }
  await Promise.all(tasks);
  return css
    .replace(CSS_URL, (match, quote: string, value: string) => {
      const data = found.get(value);
      return data === undefined || data === value ? match : `url(${quote}${data}${quote})`;
    })
    .replace(CSS_IMPORT, (match, quote: string, value: string) => {
      const data = imports.get(value);
      return data === undefined || data === value ? match : `@import ${quote}${data}${quote}`;
    });
}

/** The elements and attributes that name a file the page shows or runs (not one it navigates to). */
const SHOWN = [
  ["img", "src"],
  ["input[type=image i]", "src"],
  ["video", "src"],
  ["video", "poster"],
  ["audio", "src"],
  ["source", "src"],
  ["track", "src"],
  ["link[rel~=icon i]", "href"],
  ["image", "href"],
  ["image", "xlink:href"],
  ["use", "href"],
  ["use", "xlink:href"],
  // The page's own script files run from `data:` addresses, keeping `defer`, `async` and modules.
  ["script", "src"],
] as const;

/** The page's text with the files it names written in, and a `<base>` naming its own address. */
export async function sandboxedPage(html: string, address: string): Promise<string> {
  const reader = new Reader();
  const page = new DOMParser().parseFromString(html, "text/html");
  const declared = page.querySelector("base[href]")?.getAttribute("href");
  const base = (declared === null || declared === undefined ? undefined : resolve(declared, address)) ?? address;
  for (const element of page.querySelectorAll("base")) element.remove();
  const tasks: Array<Promise<void>> = [];
  const replace = (element: Element, name: string, url: string | undefined) => {
    if (url === undefined) return;
    tasks.push(reader.dataAddress(url).then((data) => void (data !== undefined && element.setAttribute(name, data))));
  };
  for (const [selector, name] of SHOWN) {
    for (const element of page.querySelectorAll(selector)) {
      const value = element.getAttribute(name);
      if (value !== null && !value.startsWith("data:")) replace(element, name, resolve(value, base));
    }
  }
  for (const element of page.querySelectorAll("img[srcset], source[srcset]")) {
    const candidates = element.getAttribute("srcset")!.split(",").map((candidate) => candidate.trim().split(/\s+/));
    tasks.push(
      Promise.all(
        candidates.map(async ([value, ...descriptor]) => {
          const url = value === undefined ? undefined : resolve(value, base);
          const data = url === undefined ? undefined : await reader.dataAddress(url);
          return [data ?? value, ...descriptor].join(" ");
        }),
      ).then((written) => element.setAttribute("srcset", written.join(", "))),
    );
  }
  for (const link of page.querySelectorAll("link[rel~=stylesheet i][href]")) {
    const url = resolve(link.getAttribute("href")!, base);
    if (url === undefined) continue;
    tasks.push(
      reader.text(url).then(async (css) => {
        if (css === undefined) return;
        const style = page.createElement("style");
        for (const name of ["media", "title"]) {
          const value = link.getAttribute(name);
          if (value !== null) style.setAttribute(name, value);
        }
        style.textContent = await inlineCss(css, url, reader);
        link.replaceWith(style);
      }),
    );
  }
  for (const style of page.querySelectorAll("style")) {
    tasks.push(inlineCss(style.textContent ?? "", base, reader).then((css) => void (style.textContent = css)));
  }
  for (const element of page.querySelectorAll("[style]")) {
    tasks.push(inlineCss(element.getAttribute("style")!, base, reader).then((css) => element.setAttribute("style", css)));
  }
  await Promise.all(tasks);
  const own = page.createElement("base");
  own.setAttribute("href", base);
  page.head.prepend(own);
  return `<!doctype html>${page.documentElement.outerHTML}`;
}

/** The manifest sandbox page a page from the computer runs in (extension/sandbox/render-frame.js). */
const RENDER_FRAME = "render-frame.html";

/** What a frame is showing: the address it was given, and the page once read. */
interface Showing {
  readonly address: string;
  readonly ticket: string;
  page?: string;
  ready: boolean;
}

/** Each frame's current page, so a late read cannot overwrite a newer one. */
const shown = new WeakMap<HTMLIFrameElement, Showing>();
/** Which frame each sandbox page's ticket belongs to. */
const tickets = new Map<string, WeakRef<HTMLIFrameElement>>();

const forget = (frame: HTMLIFrameElement): boolean => {
  const showing = shown.get(frame);
  if (showing === undefined) return false;
  shown.delete(frame);
  tickets.delete(showing.ticket);
  return true;
};

/** Hands the page to the frame's sandbox page once both are ready, and again if it reloads. */
function deliver(frame: HTMLIFrameElement, showing: Showing): void {
  if (!showing.ready || showing.page === undefined || shown.get(frame) !== showing) return;
  // The sandbox page's origin is opaque, so no narrower target can be named; the window is this frame's own.
  frame.contentWindow?.postMessage({ cupolaPage: showing.ticket, html: showing.page }, "*");
}

let listening = false;

/** The sandbox page says it is ready by its ticket; only the frame holding that ticket is answered. */
function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener("message", (event) => {
    const ticket = (event.data as { readonly cupolaFrameReady?: unknown } | null)?.cupolaFrameReady;
    if (typeof ticket !== "string") return;
    const frame = tickets.get(ticket)?.deref();
    if (frame === undefined) {
      tickets.delete(ticket);
      return;
    }
    const showing = shown.get(frame);
    if (showing?.ticket !== ticket || event.source !== frame.contentWindow) return;
    event.stopImmediatePropagation();
    showing.ready = true;
    deliver(frame, showing);
  });
}

/** Shows the page at `address` in an opaque frame through the sandbox page. */
async function showPage(frame: HTMLIFrameElement, address: string, setSrc: (value: string) => void): Promise<void> {
  listen();
  forget(frame);
  const target = new URL(address);
  const showing: Showing = { address, ticket: crypto.randomUUID(), ready: false };
  shown.set(frame, showing);
  tickets.set(showing.ticket, new WeakRef(frame));
  setSrc(`${location.origin}/${RENDER_FRAME}?ticket=${showing.ticket}${target.hash}`);
  target.hash = "";
  let page: string;
  try {
    const response = await fetch(target.href);
    page = response.ok ? await sandboxedPage(await response.text(), target.href) : unavailable(await refusal(response));
  } catch {
    page = unavailable("Open it again.");
  }
  showing.page = page;
  deliver(frame, showing);
}

/**
 * Sets a frame's address. React sets `src` before `sandbox` and before the frame is in the page, so
 * whether the frame is opaque is decided once the current task's attribute writes are done: the
 * address is held until then, and nothing loads in between.
 */
export function setFrameAddress(frame: HTMLIFrameElement, address: string, setSrc: (value: string) => void): void {
  if (!isComputerFile(address)) {
    forget(frame);
    setSrc(address);
    return;
  }
  const pending: Showing = { address, ticket: "", ready: false };
  forget(frame);
  shown.set(frame, pending);
  queueMicrotask(() => {
    if (shown.get(frame) !== pending) return;
    if (isOpaque(frame)) void showPage(frame, address, setSrc);
    else {
      shown.delete(frame);
      setSrc(address);
    }
  });
}
