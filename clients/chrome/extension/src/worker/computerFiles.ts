/**
 * Files from the paired computer on the extension's own addresses: `<img>`, `<video>` and links in
 * a Cupola tab name `chrome-extension://<id>/computer-file/api/assets/<token>/<file>` (the tab's
 * prelude turns T3's asset addresses into these, app/computerFiles.ts), and this worker answers
 * them with the bytes it reads from the computer through the sealed channel (host/t3Files.ts).
 * Only the extension's own pages can ask: the manifest lists no web-accessible resource.
 */
import { COMPUTER_FILE_PREFIX, COMPUTER_KEY } from "../seam/protocol.ts";
import { recordCall } from "./callLog.ts";
import { assetFromComputer, COMPUTER_QUIET, type FileRequest } from "./host/t3Files.ts";

interface FetchEventLike extends Event {
  readonly request: Request;
  readonly respondWith: (response: Promise<Response>) => void;
}

/**
 * The computer file an extension address names: T3's path and query, and the other paired computer
 * it is on (`/computer-file/@<key>/…`; none for this computer), or `undefined`.
 */
export function computerFileOf(
  url: string,
  origin: string,
): { readonly pathname: string; readonly search: string; readonly computer?: string } | undefined {
  // By prefix: a URL parser names an extension origin "null" outside Chrome.
  if (!url.startsWith(`${origin}/`)) return undefined;
  const parsed = new URL(url);
  if (!parsed.pathname.startsWith(`${COMPUTER_FILE_PREFIX}/`)) return undefined;
  const rest = parsed.pathname.slice(COMPUTER_FILE_PREFIX.length);
  const other = /^\/@([^/]+)(\/.*)$/.exec(rest);
  if (other === null) return { pathname: rest, search: parsed.search };
  if (!COMPUTER_KEY.test(other[1]!)) return undefined;
  return { pathname: other[2]!, search: parsed.search, computer: other[1]! };
}

/**
 * Answers the extension's own `/computer-file/…` addresses. Registered at the worker's top level,
 * so a request that starts the worker reaches it. `request` resolves to the named computer's
 * `http.request` (this computer when none is named), or `undefined` when it is not paired.
 */
export function serveComputerFiles(request: (computer?: string) => Promise<FileRequest | undefined>): void {
  (self as unknown as { addEventListener: (type: "fetch", listener: (event: FetchEventLike) => void) => void }).addEventListener(
    "fetch",
    (event) => {
      const file = computerFileOf(event.request.url, self.location.origin);
      if (file === undefined) return;
      if (event.request.method !== "GET") {
        event.respondWith(Promise.resolve(new Response(null, { status: 405 })));
        return;
      }
      event.respondWith(
        (async () => {
          const hostRequest = await request(file.computer);
          if (hostRequest === undefined) {
            return new Response(COMPUTER_QUIET, { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
          }
          const answer = await assetFromComputer(hostRequest, file.pathname, file.search);
          recordCall("http", "GET /computer-file/api/assets/…", answer.status === 200 ? "answered" : "refused");
          return new Response(answer.bytes as Uint8Array<ArrayBuffer>, { status: answer.status, headers: answer.headers });
        })(),
      );
    },
  );
}
