/**
 * Files from the paired computer in T3's web app, installed by the prelude before the app starts.
 * The app builds every file address from "this computer" (`http://this-computer.cupola.invalid`),
 * which reaches no network, and uses the two browser features a port cannot stand in for:
 *
 * - **An element's address** (`<img src>`, `<video src>`, `<a href>`): a Project's icon, an
 *   attachment's preview. An address that names one of T3's assets on a link address becomes the
 *   extension's own `/computer-file/…` address as it is set, which the service worker answers
 *   with the file from the computer (worker/computerFiles.ts). Any other address is untouched.
 *   A sandboxed frame's page is read by the tab and shown in Cupola's sandbox page instead
 *   (sandboxedFrames.ts): the worker never sees an opaque-origin frame's requests.
 * - **`XMLHttpRequest`** for an attachment upload (upstream's `attachmentUploadQueue.ts` wants
 *   upload progress). A request to a link address is sent through the worker's port instead
 *   (seam/linkFetch.ts `cupolaUpload`), with progress as the computer acknowledges chunks; a
 *   request to any other address is the browser's own.
 *
 * - **A download** (upstream's "Download" on a sent file clicks a link with `download` set). The
 *   browser's download manager does not ask the worker for an extension address, so a click on
 *   such a link is `cupolaDownload` (seam/linkFetch.ts): the tab reads the file through the worker
 *   and hands the download manager the bytes. Upstream's "Save file" in a preview already reads
 *   the bytes itself (`fetch`, then a `blob:` link), which needs nothing here.
 * - **`window.open`** on one of T3's assets opens the file in its own tab (`cupolaOpenFile`).
 *
 * What upstream cannot say is said by a notice (T3's own toast): a download that failed, and the
 * computer's reason for refusing an upload (upstream keeps only "Upload rejected (422)").
 *
 * No upstream file changes: the app keeps resolving addresses and uploading as it does anywhere.
 */
import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import { cupolaDownload, cupolaOpenFile, cupolaUpload } from "../seam/linkFetch.ts";
import { COMPUTER_FILE_PREFIX, computerFileAddress, isLinkUrl } from "../seam/protocol.ts";
import { setFrameAddress } from "./sandboxedFrames.ts";

/** A notice in T3's app, in the owner's words. */
const notice = (title: string, description: string): void => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

/** Whether an address is one of the extension's own for a file from the computer. */
const isComputerFile = (url: string): boolean => url.startsWith(`${location.origin}${COMPUTER_FILE_PREFIX}/`);

/** The file name an address ends with, for a link that names none. */
const nameIn = (url: string): string => {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? "") || "download";
  } catch {
    return "download";
  }
};

/**
 * A scripted click on a link that downloads a file from the computer saves it through the tab, and
 * `window.open` on one opens it in its own tab. Anything else is the browser's own.
 */
function installDownloads(): void {
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
    if (!this.hasAttribute("download") || !isComputerFile(this.href)) return click.call(this);
    const name = this.download || nameIn(this.href);
    cupolaDownload(this.href, name).catch((error: unknown) => {
      notice(`Could not download ${name}`, error instanceof Error && error.message !== "" ? error.message : "The file is unavailable.");
    });
  };
  const open = window.open;
  window.open = function (this: Window, url?: string | URL, ...rest: Array<string | undefined>): Window | null {
    const address = url === undefined ? "" : String(url);
    const file = isComputerFile(address) ? address : computerFileAddress(address, location.origin);
    if (file === undefined) return open.call(this, url, ...rest);
    cupolaOpenFile(file);
    return null;
  };
}

/** The attributes and properties that name a file to load. */
const ADDRESS_ATTRIBUTES = new Set(["src", "href", "poster"]);

const rewritten = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  return computerFileAddress(value, location.origin) ?? value;
};

function patchProperty(prototype: object, name: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
  if (descriptor?.set === undefined || descriptor.get === undefined) return;
  const set = descriptor.set;
  Object.defineProperty(prototype, name, {
    ...descriptor,
    set(this: unknown, value: unknown) {
      set.call(this, rewritten(value));
    },
  });
}

/** A frame's address: a sandboxed frame shows a page from the computer in Cupola's sandbox page (sandboxedFrames.ts). */
function patchFrameSrc(): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src");
  if (descriptor?.set === undefined) return;
  const set = descriptor.set;
  Object.defineProperty(HTMLIFrameElement.prototype, "src", {
    ...descriptor,
    set(this: HTMLIFrameElement, value: unknown) {
      setFrameAddress(this, String(rewritten(String(value))), (address) => set.call(this, address));
    },
  });
}

function installFileAddresses(): void {
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (this: Element, name: string, value: string): void {
    if (!ADDRESS_ATTRIBUTES.has(name.toLowerCase())) return setAttribute.call(this, name, value);
    const address = rewritten(value) as string;
    if (this instanceof HTMLIFrameElement && name.toLowerCase() === "src") {
      return setFrameAddress(this, String(address), (frameAddress) => setAttribute.call(this, name, frameAddress));
    }
    setAttribute.call(this, name, address);
  };
  patchFrameSrc();
  for (const [prototype, names] of [
    [HTMLImageElement.prototype, ["src"]],
    [HTMLMediaElement.prototype, ["src"]],
    [HTMLVideoElement.prototype, ["poster"]],
    [HTMLSourceElement.prototype, ["src"]],
    [HTMLAnchorElement.prototype, ["href"]],
  ] as const) {
    for (const name of names) patchProperty(prototype, name);
  }
}

const NativeXMLHttpRequest = globalThis.XMLHttpRequest;

/**
 * An `XMLHttpRequest` whose request to a link address is an upload through the worker. Only what
 * an upload uses is carried over the link: `open`, `setRequestHeader("Content-Type")`, `send` with
 * a file, `abort`, `status`, upload progress, and the `load`, `error` and `abort` events.
 */
class LinkAwareXMLHttpRequest extends NativeXMLHttpRequest {
  #link: { readonly url: string; contentType: string; abort?: () => void; status: number } | undefined;

  override open(method: string, url: string | URL, ...rest: Array<unknown>): void {
    if (isLinkUrl(url)) {
      this.#link = { url: String(url), contentType: "", status: 0 };
      if (method.toUpperCase() !== "POST") throw new DOMException("Only an upload is sent to the computer this way.", "NotSupportedError");
      return;
    }
    this.#link = undefined;
    (super.open as (...args: Array<unknown>) => void)(method, url, ...rest);
  }

  override setRequestHeader(name: string, value: string): void {
    if (this.#link === undefined) return super.setRequestHeader(name, value);
    if (name.toLowerCase() === "content-type") this.#link.contentType = value;
  }

  override get status(): number {
    return this.#link === undefined ? super.status : this.#link.status;
  }

  override send(body?: Document | XMLHttpRequestBodyInit | null): void {
    const link = this.#link;
    if (link === undefined) return super.send(body);
    const file = body instanceof Blob ? body : new Blob(body === null || body === undefined ? [] : [body as BlobPart]);
    const upload = cupolaUpload({
      url: link.url,
      file,
      mimeType: link.contentType || file.type || "application/octet-stream",
      onProgress: (progress) =>
        this.upload.dispatchEvent(
          new ProgressEvent("progress", { lengthComputable: true, loaded: Math.round(progress * file.size), total: file.size }),
        ),
    });
    link.abort = upload.abort;
    upload.done.then(
      () => {
        link.status = 204;
        this.dispatchEvent(new ProgressEvent("load"));
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : "";
        if (message === "Upload cancelled") {
          this.dispatchEvent(new ProgressEvent("abort"));
          return;
        }
        const status = (error as { readonly status?: unknown } | null)?.status;
        if (typeof status !== "number") {
          this.dispatchEvent(new ProgressEvent("error"));
          return;
        }
        // The computer's refusal: upstream reads only the status, so Cupola says the sentence.
        console.warn(`Cupola: the file was not attached. ${message}`);
        // Without a sentence from the computer upstream's own "Upload rejected" row is all there is to say.
        if (!message.startsWith("Upload rejected (")) {
          notice(`Could not attach ${body instanceof File && body.name !== "" ? body.name : "the file"}`, message);
        }
        link.status = status;
        this.dispatchEvent(new ProgressEvent("load"));
      },
    );
  }

  override abort(): void {
    if (this.#link === undefined) return super.abort();
    this.#link.abort?.();
  }
}

/** Installs them all. Called once, by the prelude, before upstream's app starts. */
export function installComputerFiles(): void {
  installFileAddresses();
  installDownloads();
  globalThis.XMLHttpRequest = LinkAwareXMLHttpRequest;
}
